// Ember Pump Bot Sprint — paper trading bot for pump.fun replay.
// Ranking final kit ini adalah Net PnL (SOL), BUKAN Sharpe: yang menang
// adalah PnL bersih tertinggi di atas 0 SOL, dengan guardrail >= 20 koin
// yang di-round-trip >= 0.01 SOL dan max drawdown <= 50%. Modal kertas
// 10 SOL, maks 5 posisi terbuka, maks 16 orders per batch, latensi 2 slot.
//
// Ide: beli pullback di koin yang SUDAH terbukti ramai (bukan koin baru
// mentah). Koin harus naik jauh dari harga awalnya, lalu turun dari
// puncaknya tapi masih di atas harga awal — itu tanda ada pembeli nyata
// yang kembali, bukan koin mati. Keluar cepat: stop-loss ketat, take
// profit moderat, trailing yang mengunci sebagian besar kenaikan, plus
// batas waktu pegang supaya modal tidak tertahan di koin lesu.
//
// Semua hitungan harga memakai BigInt (rasio reserve) supaya deterministik:
// dua kali eksekusi harness harus menghasilkan log aksi yang identik.
// Tidak ada jam, random, env, atau network di bot ini.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ---- Varian A (FINAL, PnL-first, pullback sedang) ----
// Dipilih dari 3 varian: satu-satunya dengan dev PnL positif (+0.0217 SOL)
// dan guardrail lolos (34 koin). Varian B (-0.0214 SOL, fee 0.088 SOL
// memakan semua untung) dan Varian C (-0.0416 SOL, hanya 11 koin,
// guardrail GAGAL) ditolak berdasarkan angka, dicatat di NOTES.md.
// Koin harus: reserve nyata >= 25 SOL, >= 30 trade, >= 55% trade-nya buy,
// puncak >= +60% dari harga awal, harga sekarang <= 75% puncak dan
// masih >= +20% dari harga awal.
const MIN_REAL_SOL = 25n;
const MIN_TRADES = 30;
const MIN_BUY_SHARE_BPS = 5500;
const PEAK_MIN_BPS = 6000;
const RETRACE_MAX_BPS = 7500;
const FLOOR_MIN_BPS = 2000;
// Ukuran posisi dan keluar.
const STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 4n) / 100n; // 0.04 SOL
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL (guardrail)
const STOP_BPS = -700; // -7%
const TAKE_BPS = 2500; // +25%
const TRAIL_ARM_BPS = 1500; // trailing aktif di atas +15%
const TRAIL_KEEP_BPS = 9000; // jual kalau turun ke 90% dari puncak posisi
const STALL_SLOTS = 900; // di bawah 0 setelah 900 slot -> keluar
const MAX_HOLD_SLOTS = 1800; // di bawah +15% setelah 1800 slot -> keluar
const RETRY_COOLDOWN_SLOTS = 100;
const MAX_SLIPPAGE_BPS = 10_000;

const SOL = LAMPORTS_PER_SOL;

interface Coin {
  baseQ: bigint;
  baseT: bigint;
  peakQ: bigint;
  peakT: bigint;
  buys: number;
  trades: number;
  decided: boolean;
  cooldownUntil: number;
  entryQ: bigint;
  entryT: bigint;
  entrySlot: number;
  peakQAfter: bigint;
  peakTAfter: bigint;
}

const coins = new Map<string, Coin>();

function priceOf(q: bigint, t: bigint): { q: bigint; t: bigint } | null {
  if (q <= 0n || t <= 0n) return null;
  return { q, t };
}

// Bandingkan harga a vs b: >0 kalau a lebih mahal dari b.
function cmpPrice(a: { q: bigint; t: bigint }, b: { q: bigint; t: bigint }): number {
  const left = a.q * b.t;
  const right = b.q * a.t;
  if (left > right) return 1;
  if (left < right) return -1;
  return 0;
}

// Return harga sekarang vs harga acuan, dalam bps (integer, BigInt).
function returnBps(now: { q: bigint; t: bigint }, ref: { q: bigint; t: bigint }): number {
  const num = (now.q * ref.t - ref.q * now.t) * 10000n;
  const den = ref.q * now.t;
  return Number(num / den);
}

function coinFor(mint: string, q: bigint, t: bigint): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      baseQ: q,
      baseT: t,
      peakQ: q,
      peakT: t,
      buys: 0,
      trades: 0,
      decided: false,
      cooldownUntil: 0,
      entryQ: 0n,
      entryT: 0n,
      entrySlot: 0,
      peakQAfter: 0n,
      peakTAfter: 0n,
    };
    coins.set(mint, c);
  }
  return c;
}

await runBot({
  onBatch(state, batch) {
    const orders: Array<BuyInput | SellInput> = [];
    const slot = state.slot;
    const txFee = state.txFeeLamports();

    // 1) Fill yang gagal/ditolak: beri kesempatan beli ulang setelah jeda.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status !== 'filled') {
        const c = coins.get(f.mint);
        if (c !== undefined) {
          c.decided = false;
          c.cooldownUntil = slot + RETRY_COOLDOWN_SLOTS;
        }
      }
    }

    // 2) Kelola posisi yang sedang dipegang: stop, take profit, trailing, stall.
    for (const [mint, hold] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (now === null) continue;
      const c = coins.get(mint);
      if (c === undefined || c.entryT === 0n) continue;
      const entry = { q: c.entryQ, t: c.entryT };
      const ret = returnBps(now, entry);
      // Perbarui puncak setelah entry (untuk trailing).
      if (c.peakTAfter === 0n || cmpPrice(now, { q: c.peakQAfter, t: c.peakTAfter }) > 0) {
        c.peakQAfter = now.q;
        c.peakTAfter = now.t;
      }
      const peakRet = returnBps({ q: c.peakQAfter, t: c.peakTAfter }, entry);
      const heldSlots = slot - c.entrySlot;
      let sell = false;
      if (ret <= STOP_BPS) sell = true; // stop-loss ketat: potong rugi cepat
      else if (ret >= TAKE_BPS) sell = true; // take profit: kunci untung
      else if (peakRet >= TRAIL_ARM_BPS && ret <= Math.floor((peakRet * TRAIL_KEEP_BPS) / 10000)) sell = true;
      else if (heldSlots >= STALL_SLOTS && ret < 0) sell = true; // lesu dan rugi -> keluar
      else if (heldSlots >= MAX_HOLD_SLOTS && ret < TRAIL_ARM_BPS) sell = true; // terlalu lama tanpa naik
      if (sell && hold.token_amount > 0n) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: hold.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }

    // 3) Cari pembelian baru dari events di batch ini, seurutan slot.
    const caps = state.hello.caps;
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    // Kurangi slot untuk sell yang baru dikirim di atas? Sell membebaskan
    // posisi, jadi tidak mengurangi jatah beli; beli dihitung terpisah.
    const seenThisBatch = new Set<string>();
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (seenThisBatch.has(e.mint)) continue;
      seenThisBatch.add(e.mint);
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) continue;
      // Guard revisi: jangan beli koin yang reserve nyatanya kosong —
      // kurva tanpa token nyata tidak bisa dieksekusi dengan wajar,
      // walau reserve virtualnya terlihat ada.
      if (curve.real_token_reserves <= 0n || curve.real_quote_reserves < 0n) continue;
      const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (now === null) continue;
      const c = coinFor(e.mint, now.q, now.t);
      // Perbarui statistik koin dari event ini.
      if (e.event === 'TradeEvent') {
        c.trades += 1;
        if (e.is_buy) c.buys += 1;
      }
      if (cmpPrice(now, { q: c.peakQ, t: c.peakT }) > 0) {
        c.peakQ = now.q;
        c.peakT = now.t;
      }
      // Syarat beli: koin terbukti ramai, puncak tinggi, pullback sehat.
      if (c.decided) continue;
      if (slot < c.cooldownUntil) continue;
      if (state.positions.has(e.mint)) continue;
      if (curve.trades < MIN_TRADES) continue;
      const realSol = curve.real_quote_reserves / SOL;
      if (realSol < MIN_REAL_SOL) continue;
      if (c.trades > 0 && (c.buys * 10000) / c.trades < MIN_BUY_SHARE_BPS) continue;
      const base = { q: c.baseQ, t: c.baseT };
      const peak = { q: c.peakQ, t: c.peakT };
      if (returnBps(peak, base) < PEAK_MIN_BPS) continue;
      if (returnBps(now, peak) > RETRACE_MAX_BPS - 10000) continue; // now <= 75% peak
      if (returnBps(now, base) < FLOOR_MIN_BPS) continue;
      const cap = state.maxBuyLamports(e.mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (slots <= 0 || free < amount + txFee) continue;
      // Beli. Catat entry di harga sekarang (harga eksekusi bisa bergeser
      // 2 slot kemudian; selisih itu bagian dari risiko latensi).
      c.decided = true;
      c.entryQ = now.q;
      c.entryT = now.t;
      c.entrySlot = slot;
      c.peakQAfter = now.q;
      c.peakTAfter = now.t;
      orders.push({
        side: 'buy',
        mint: e.mint,
        quote_lamports: amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      free -= amount + txFee;
      slots -= 1;
    }
    return orders;
  },
});

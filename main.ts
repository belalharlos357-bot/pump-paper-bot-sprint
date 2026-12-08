// Pump.fun 6H Paper Bot Sprint 参赛机器人 V1：毕业骑乘 + 回调金字塔。
//
// 策略一句话：只用相对信号入场——真实储备进入毕业区且资金持续流入时骑乘（入场 A），
// 或有机涌浪后回调到高点下方时分批买入（入场 B）；赢家按价格台阶金字塔加仓，
// 分批止盈锁定利润，紧移动止盈与止损回收仓位槽；小额探针往返补足 20 币达标门槛，
// 全局回撤刹车在权益回落时自动降仓。无时钟、无随机，同一数据两次运行逐字节一致。
//
// 运行方式：评分器以 `node /bot/main.ts` 执行，SDK 垫片在 vendor/makefun-bot.ts。

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---------------- 参数（相对量为主，不依赖 dev 绝对价位） ----------------
const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 曲线费 95+30 bps，与 hello.fees 回退值一致的近似

// 入场 A（毕业骑乘）
const A_MIN_RQ_SOL = 35; // 真实储备下限（毕业约 85 SOL）
const A_MAX_RQ_SOL = 78; // 储备上限：再高剩余空间不足
const A_MIN_NET60_SOL = 1.2; // 近 60 slots 净流入下限
const A_MIN_BUYERS60 = 5; // 近 60 slots 不同买家下限
const A_NEAR_HIGH = 0.88; // 价格至少为近 150 slots 高点的 88%（不追极端顶部，也不接崩盘）
const A_STAKE_SOL = 0.3; // 首仓
const A_MAX_STAKE_SOL = 1.1; // 单币总投入上限

// 入场 B（回调金字塔）
const B_MIN_RQ_SOL = 10;
const B_MAX_RQ_SOL = 50;
const B_MIN_SURGE = 1.9; // 近 150 slots 高点相对窗口起点涨幅下限
const B_PULLBACK_LO = 0.62; // 回调区间下限（相对高点）
const B_PULLBACK_HI = 0.88; // 回调区间上限
const B_MIN_BUYERS60 = 5;
const B_MAX_TOP_SHARE = 0.6; // 最大买家份额上限（防 bundle 主导）
const B_STAKE_SOL = 0.2;
const B_MAX_STAKE_SOL = 0.9;

// 通用入场与加仓
const MIN_AGE_SLOTS = 100; // 币龄下限：跳过开盘 bundle 阶段
const ADD_STEP = 0.15; // 价格较上次加仓价上涨 15% 才加仓
const ADD_SOL = 0.25; // 每步加仓额
const ADD_MIN_UP = 1.12; // 持仓总市值至少为成本 1.12 倍才加仓（只给已证明的赢家加仓）
const MAX_EXPOSURE_SOL = 4.2; // 全部持仓成本上限
const MAX_MAIN = 4; // 主仓数量上限（5 个槽留 1 个给探针）
const MIN_BUY_SOL = 0.01; // 最小买入（与达标往返门槛一致）
const BUY_SLIP_BPS = 3000; // 买入滑点上限
const MAX_ENTRIES_PER_COIN = 2;
const REENTRY_COOLDOWN = 600; // 出场后冷却 slots

// 出场
const STOP_LOSS = 0.15; // 总市值跌破成本 85% 全出（pump 砸盘有跳空，止损宜紧不宜松）
const TRAIL_ARM = 1.2; // 总市值达成本 1.25 倍后启动移动止盈
const TRAIL = 0.22; // 自峰值回落 22% 全出
const TP1_MULT = 1.6; // 分批止盈一档
const TP1_FRAC = 0.3;
const TP2_MULT = 2.6; // 分批止盈二档
const TP2_FRAC = 0.35; // 卖出剩余仓位的比例
const FADE_NET40_SOL = -2.0; // 近 40 slots 净流出超过 2 SOL 视为资金反转
const BIG_SELL_SOL = 4.0; // 单笔 recorded 卖单达到 4 SOL 视为砸盘
const RIDE_RQ_SOL = 72; // 储备达到此值临近毕业：豁免砸盘与时间止损
const MAX_HOLD_SLOTS = 2200; // 时间止损
const HOLD_MIN_UP = 1.25; // 持有超时且总市值不足成本 1.25 倍才出

// 回撤刹车（按权益峰值回撤分档降仓）
const BRAKE1_DD = 0.12;
const BRAKE1_SCALE = 0.55;
const BRAKE2_DD = 0.2;
const BRAKE2_SCALE = 0.35;
const BRAKE_HALT_DD = 0.28; // 停主仓新入场

// Guardrail 探针：按区块时间配速补足达标币数
const PROBE_SOL = 0.02;
const PROBE_MIN_RQ_SOL = 2.5;
const PROBE_MIN_NET30_SOL = -0.3;
const TARGET_COINS = 26;
const PACE_SECS = 9000; // 2.5 小时内补满
const LATE_SECS = 18000; // 5 小时后进入兜底加速
const LATE_MIN_COINS = 22;

const KEEP_SLOTS = 420; // tape 保留窗口

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: TradeRec[];
  entries: number;
  lastExit: number;
  earlyBuySol: number; // 创建后 15 slots 内的买入 SOL 合计（识别 bundle 发射）
  highAll: number; // 历史最高价
  flushed: boolean; // 价格曾自高点回落至 60% 以下（bundle 已被洗出）
}

interface Held {
  opened: number;
  kind: 'A' | 'B';
  invested: number; // 已投入 SOL（买入额合计）
  soldSol: number; // 分批止盈已卖出回收的 SOL（计入总市值，避免止盈后误触发移动止盈）
  peakValue: number; // 总市值峰值（已回收 + 剩余平仓市值）
  lastValue: number; // 最近一批的总市值
  lastAddPrice: number;
  tpStage: number; // 0 未止盈，1 已过一档，2 已过二档
  exiting: boolean;
  filled: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Map<Pubkey, boolean>(); // mint -> 是否已发出卖单
const boughtCoins = new Set<Pubkey>(); // 有 ≥0.01 SOL 买入成交的币
const countedCoins = new Set<Pubkey>(); // 已完成往返的达标币（估算口径）
let peakEquity = 0;
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;
let firstSlot: number | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12, earlyBuySol: 0, highAll: 0, flushed: false };
    tapes.set(mint, t);
  }
  return t;
}

interface WinStats {
  net: number;
  buySol: number;
  buys: number;
  buyers: number;
  topShare: number;
  high: number;
  startPrice: number;
  trades: number;
}

// 计算近 w slots 的资金流与价格统计（tape 已按 slot 升序）
function windowStats(t: Tape, now: number, w: number): WinStats {
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let high = 0;
  let startPrice = -1;
  let trades = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= now - w) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    trades++;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
  }
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  return {
    net: buySol - sellSol,
    buySol,
    buys,
    buyers: byUser.size,
    topShare: buySol > 0 ? top / buySol : 1,
    high,
    startPrice,
    trades,
  };
}

// 持仓平仓市值（SOL，扣曲线费与 tx 费），与评分器权益口径一致的近似
function closeValueSol(tokens: bigint, vq: bigint, vt: bigint, txSol: number): number {
  const t = Number(tokens);
  if (t <= 0) return 0;
  const gross = (t * Number(vq)) / (Number(vt) + t) / LAMPORTS;
  const net = gross * (1 - CURVE_FEE) - txSol;
  return net > 0 ? net : 0;
}

const BUNDLE_EARLY_SOL = 10; // 创建后 15 slots 内买入达 10 SOL 视为 bundle 发射
const MIN_AVG_BUY_SOL = 0.045; // 近 60 slots 平均买单下限（过滤小额刷量磨盘）

function entryKind(t: Tape, now: number, price: number, rqSol: number): 'A' | 'B' | null {
  if (t.created === null || now - t.created < MIN_AGE_SLOTS) return null;
  const w60 = windowStats(t, now, 60);
  const w150 = windowStats(t, now, 150);
  const w30 = windowStats(t, now, 30);
  if (w150.high <= 0 || w150.startPrice <= 0) return null;
  if (w60.buys === 0 || w60.buySol / w60.buys < MIN_AVG_BUY_SOL) return null;
  const bundled = t.earlyBuySol >= BUNDLE_EARLY_SOL;
  // 入场 A：毕业骑乘。bundle 发射的币必须先经历洗盘（自高点回落 40%）并重新站上高点附近才可骑乘，
  // 否则 bundle 钱包的单槽砸盘无法用止损防御（成交延迟 2 slots，砸盘在 1 slot 内完成）。
  if (
    rqSol >= A_MIN_RQ_SOL &&
    rqSol <= A_MAX_RQ_SOL &&
    w60.net > A_MIN_NET60_SOL &&
    w30.net > 0 &&
    w60.buyers >= A_MIN_BUYERS60 &&
    w60.trades >= 4 &&
    price >= w150.high * A_NEAR_HIGH &&
    (!bundled || t.flushed)
  ) {
    return 'A';
  }
  // 入场 B：回调金字塔
  if (
    rqSol >= B_MIN_RQ_SOL &&
    rqSol <= B_MAX_RQ_SOL &&
    w150.high / w150.startPrice >= B_MIN_SURGE &&
    price >= w150.high * B_PULLBACK_LO &&
    price <= w150.high * B_PULLBACK_HI &&
    w60.net > 0 &&
    w60.buyers >= B_MIN_BUYERS60 &&
    w60.topShare <= B_MAX_TOP_SHARE &&
    w150.trades >= 6
  ) {
    return 'B';
  }
  return null;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlot === null) firstSlot = now;
    const bigSell = new Set<Pubkey>();
    const traded = new Set<Pubkey>();

    // 1) 消化成交：更新达标币计数与分批止盈回收额
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && Number(f.quote_lamports) / LAMPORTS >= MIN_BUY_SOL) {
        boughtCoins.add(f.mint);
      }
      if (f.side === 'sell') {
        const h = held.get(f.mint);
        if (h !== undefined && !f.client_id.startsWith('_')) {
          h.soldSol += Number(f.quote_lamports) / LAMPORTS;
        }
        if (boughtCoins.has(f.mint) && !state.positions.has(f.mint)) {
          countedCoins.add(f.mint);
        }
      }
    }

    // 2) 消化事件：维护 tape 与时间
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
        if (t.created !== null && e.is_buy && e.slot <= t.created + 15) t.earlyBuySol += sol;
        if (price > t.highAll) t.highAll = price;
        else if (t.highAll > 0 && price <= t.highAll * 0.6) t.flushed = true;
        traded.add(e.mint);
        if (!e.is_buy && sol >= BIG_SELL_SOL) bigSell.add(e.mint);
      }
    }
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - KEEP_SLOTS) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const pendingByMint = new Map<Pubkey, number>();
    const sellPending = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      if (po.order.side === 'sell') sellPending.add(po.order.mint);
    }

    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    const orderCap = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = [];

    // 3) 权益与回撤刹车
    let equity = Number(state.cash) / LAMPORTS;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      equity += closeValueSol(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves, txSol);
    }
    if (equity > peakEquity) peakEquity = equity;
    const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const stakeScale = dd >= BRAKE_HALT_DD ? 0 : dd >= BRAKE2_DD ? BRAKE2_SCALE : dd >= BRAKE1_DD ? BRAKE1_SCALE : 1;

    // 4) 主仓出场（优先于入场，先回收仓位槽）
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      // 总市值 = 分批止盈已回收 + 剩余仓位平仓市值；止损/移动止盈/止盈档位都按总市值判断
      const value =
        h.soldSol + closeValueSol(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves, txSol);
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const riding = rqSol >= RIDE_RQ_SOL;
      const t = tapeOf(mint);

      let exitAll = h.exiting;
      if (!exitAll && value < cost * (1 - STOP_LOSS)) exitAll = true;
      if (!exitAll && h.peakValue >= cost * TRAIL_ARM && value < h.peakValue * (1 - TRAIL)) exitAll = true;
      if (!exitAll && !riding && bigSell.has(mint)) exitAll = true;
      if (!exitAll && value < cost * 1.05 && windowStats(t, now, 40).net < FADE_NET40_SOL) exitAll = true;
      if (!exitAll && !riding && now - h.opened > MAX_HOLD_SLOTS && value < cost * HOLD_MIN_UP) exitAll = true;

      if (exitAll) {
        h.exiting = true;
        if (sellPending.has(mint) || orders.length >= orderCap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        continue;
      }

      // 分批止盈：先锁一部分利润，余仓继续骑乘
      if (!sellPending.has(mint) && orders.length < orderCap) {
        let frac = 0;
        if (h.tpStage === 0 && value >= cost * TP1_MULT) frac = TP1_FRAC;
        else if (h.tpStage === 1 && value >= cost * TP2_MULT) frac = TP2_FRAC;
        if (frac > 0) {
          const sellTokens = (pos.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
          if (sellTokens > 0n && sellTokens < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10_000 });
            h.tpStage++;
          }
        }
      }
    }

    // 5) 探针卖出：买入落地后下一批全卖，完成往返
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= orderCap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (!selling) probes.set(mint, true);
    }

    // 6) 主仓入场与金字塔加仓
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0;
    for (const [mint] of held) {
      const pos = state.positions.get(mint);
      if (pos !== undefined) exposure += Number(pos.cost_lamports) / LAMPORTS;
    }
    for (const po of state.pending.values()) {
      if (po.order.side === 'buy') exposure += Number(po.order.quote_lamports) / LAMPORTS;
    }

    if (stakeScale > 0) {
      for (const mint of traded) {
        if (orders.length >= orderCap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const h = held.get(mint);
        let want: number;
        let kind: 'A' | 'B' | null = null;
        if (h === undefined) {
          if (slotsLeft <= 0 || held.size >= MAX_MAIN) continue;
          if (t.entries >= MAX_ENTRIES_PER_COIN || now - t.lastExit < REENTRY_COOLDOWN) continue;
          kind = entryKind(t, now, price, rqSol);
          if (kind === null) continue;
          want = (kind === 'A' ? A_STAKE_SOL : B_STAKE_SOL) * stakeScale;
        } else {
          // 金字塔：只在盈利且价格站上新台阶、资金仍流入时加仓
          if (h.exiting || !h.filled) continue;
          const maxStake = h.kind === 'A' ? A_MAX_STAKE_SOL : B_MAX_STAKE_SOL;
          if (h.invested >= maxStake - MIN_BUY_SOL) continue;
          if (price < h.lastAddPrice * (1 + ADD_STEP)) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * ADD_MIN_UP) continue;
          if (windowStats(t, now, 60).net <= 0) continue;
          // 毕业骑乘仓只在储备尚有空间时加仓，避免在毕业前夜把成本抬到顶部
          if (h.kind === 'A' && rqSol > 60) continue;
          if (rqSol > A_MAX_RQ_SOL + 2) continue;
          want = Math.min(ADD_SOL * stakeScale, maxStake - h.invested);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, MAX_EXPOSURE_SOL - exposure);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < MIN_BUY_SOL) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
        free -= amount + txSol;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            kind: kind!,
            invested: amount,
            soldSol: 0,
            peakValue: 0,
            lastValue: 0,
            lastAddPrice: price,
            tpStage: 0,
            exiting: false,
            filled: false,
          });
          t.entries++;
          slotsLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }
    }

    // 7) Guardrail 探针入场：按区块时间配速补足达标币数
    const elapsedSecs =
      firstBlockTime !== null && lastBlockTime !== null
        ? lastBlockTime - firstBlockTime
        : firstSlot !== null
          ? (now - firstSlot) * 0.22
          : 0;
    const paceTarget = Math.ceil(TARGET_COINS * Math.min(1, elapsedSecs / PACE_SECS));
    const late = elapsedSecs > LATE_SECS && countedCoins.size < LATE_MIN_COINS;
    const maxProbes = late ? 2 : 1;
    if ((countedCoins.size < paceTarget || late) && probes.size < maxProbes && slotsLeft > 0) {
      for (const mint of traded) {
        if (orders.length >= orderCap || probes.size >= maxProbes) break;
        if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
        if (countedCoins.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < PROBE_MIN_RQ_SOL) continue;
        const t = tapes.get(mint)!;
        if (windowStats(t, now, 30).net < PROBE_MIN_NET30_SOL) continue;
        if (free < PROBE_SOL + 2 * txSol) break;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        probes.set(mint, false);
        free -= PROBE_SOL + txSol;
      }
    }

    return orders;
  },
});

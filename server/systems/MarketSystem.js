import crypto from 'node:crypto';
import { ServerMsg } from '../../shared/core/Protocol.js';
import {
  distance2D,
  getBaseItemId,
  isNoteItemId,
} from '../../shared/rules/Formulas.js';
import {
  addItemToContainer,
  computeTotalWeight,
  countItemInContainer,
  removeItemFromContainer,
} from './InventoryHelper.js';

/**
 * Authoritative Location-Keyed Regional Player Auction House (Buy / Sell Limit Order Book).
 * - Separate order books per zone (Oakhaven Grand Market, Whispering Wilds Outpost, Ashen Wastes Black Market)
 * - Automatic price-time priority matching with escrow protection, market tax, and territory guild tax share
 * - Claimable payouts for offline/resting counterparties persisted atomically via WorldStateStore
 */
export class MarketSystem {
  constructor({
    ecs,
    registry,
    worldState,
    guildSystem = null,
    notifyPlayer,
    sendToPlayer,
    syncPrivateState,
  }) {
    this.ecs = ecs;
    this.registry = registry;
    this.worldState = worldState;
    this.guildSystem = guildSystem;
    this.notifyPlayer = notifyPlayer;
    this.sendToPlayer = sendToPlayer;
    this.syncPrivateState = syncPrivateState;
  }

  _getConfig() {
    return (
      this.registry.gameplay?.market || {
        taxRate: 0.04,
        territoryTaxShare: 0.25,
        maxOrdersPerPlayer: 20,
        minPrice: 1,
        maxPrice: 1000000,
        orderExpiryMs: 604800000,
      }
    );
  }

  _getAccountKey(playerId) {
    const p = this.ecs.getComponent(playerId, 'Player');
    return p?.uid || p?.token || playerId;
  }

  _isNearMarketNpc(playerId) {
    const pTf = this.ecs.getComponent(playerId, 'Transform');
    if (!pTf) return false;
    for (const nid of this.ecs.query(['Npc', 'Transform'])) {
      const npc = this.ecs.getComponent(nid, 'Npc');
      const tf = this.ecs.getComponent(nid, 'Transform');
      if (tf.zoneId !== pTf.zoneId) continue;
      if (npc.role !== 'merchant' && npc.role !== 'caravan_dest') continue;
      if (distance2D(pTf.x, pTf.z, tf.x, tf.z) <= (npc.interactRange || 4.2) + 1.5) {
        return true;
      }
    }
    return false;
  }

  _isItemListable(itemId) {
    if (typeof itemId !== 'string' || !itemId) {
      return { ok: false, reason: 'Invalid item' };
    }
    if (isNoteItemId(itemId)) {
      return { ok: false, reason: 'Un-note Bank Notes at a Banker before listing on the Auction House' };
    }
    const def = this.registry.items.get(getBaseItemId(itemId));
    if (!def) return { ok: false, reason: 'Unknown item' };
    const disallowed = this.registry.gameplay?.trade?.disallowedCategories || ['cargo'];
    if (def.tradeable === false || disallowed.includes(def.category)) {
      return { ok: false, reason: `${def.name} cannot be listed on the Auction House` };
    }
    return { ok: true, def };
  }

  _getOrInitPayoutRecord(accountKey) {
    const existing = this.worldState.state.marketPayouts[accountKey];
    if (existing && typeof existing === 'object') {
      if (!existing.byZone) existing.byZone = {};
      return existing;
    }
    const fresh = { accountKey, byZone: {} };
    this.worldState.state.marketPayouts[accountKey] = fresh;
    return fresh;
  }

  _addPayoutSilver(accountKey, zoneId, amount, touchedPayoutKeys) {
    if (amount <= 0) return;
    const rec = this._getOrInitPayoutRecord(accountKey);
    if (!rec.byZone[zoneId]) rec.byZone[zoneId] = { silver: 0, items: [] };
    rec.byZone[zoneId].silver = (rec.byZone[zoneId].silver || 0) + amount;
    touchedPayoutKeys.add(accountKey);
  }

  _addPayoutItem(accountKey, zoneId, itemId, qty, touchedPayoutKeys) {
    if (qty <= 0) return;
    const rec = this._getOrInitPayoutRecord(accountKey);
    if (!rec.byZone[zoneId]) rec.byZone[zoneId] = { silver: 0, items: [] };
    const existing = rec.byZone[zoneId].items.find((x) => x.itemId === itemId);
    if (existing) existing.qty += qty;
    else rec.byZone[zoneId].items.push({ itemId, qty });
    touchedPayoutKeys.add(accountKey);
  }

  _countPlayerOrders(accountKey) {
    let count = 0;
    for (const ord of Object.values(this.worldState.state.marketOrders)) {
      if (ord.ownerKey === accountKey && ord.remainingQty > 0) count++;
    }
    return count;
  }

  _findOnlinePlayerByAccountKey(accountKey) {
    for (const pid of this.ecs.query(['Player'])) {
      const p = this.ecs.getComponent(pid, 'Player');
      if ((p?.uid || p?.token) === accountKey) return pid;
    }
    return null;
  }

  /**
   * Build and send current zone's Regional Market Snapshot to a player.
   */
  syncMarketState(playerId, zoneIdOverride = null) {
    const tf = this.ecs.getComponent(playerId, 'Transform');
    if (!tf) return;
    const zoneId = zoneIdOverride || tf.zoneId;
    const accountKey = this._getAccountKey(playerId);
    const now = Date.now();

    const sellOrders = [];
    const buyOrders = [];
    const myOrders = [];

    for (const ord of Object.values(this.worldState.state.marketOrders)) {
      if (!ord || ord.remainingQty <= 0 || (ord.expiresAt && now >= ord.expiresAt)) continue;
      if (ord.ownerKey === accountKey) {
        myOrders.push(ord);
      }
      if (ord.zoneId !== zoneId) continue;
      if (ord.side === 'sell') sellOrders.push(ord);
      else if (ord.side === 'buy') buyOrders.push(ord);
    }

    sellOrders.sort((a, b) => a.unitPrice - b.unitPrice || a.createdAt - b.createdAt);
    buyOrders.sort((a, b) => b.unitPrice - a.unitPrice || a.createdAt - b.createdAt);
    myOrders.sort((a, b) => b.createdAt - a.createdAt);

    const payoutRec = this.worldState.state.marketPayouts[accountKey];
    const zonePayout = payoutRec?.byZone?.[zoneId] || { silver: 0, items: [] };
    const cfg = this._getConfig();

    this.sendToPlayer?.(playerId, ServerMsg.MARKET_STATE, {
      zoneId,
      taxRate: cfg.taxRate ?? 0.04,
      sellOrders: sellOrders.slice(0, 80),
      buyOrders: buyOrders.slice(0, 80),
      myOrders: myOrders.slice(0, 30),
      claimable: {
        silver: zonePayout.silver || 0,
        items: zonePayout.items || [],
      },
    });
  }

  async handleAction(playerId, payload = {}) {
    const { mode } = payload;
    const pTf = this.ecs.getComponent(playerId, 'Transform');
    const player = this.ecs.getComponent(playerId, 'Player');
    const inv = this.ecs.getComponent(playerId, 'Inventory');
    const equip = this.ecs.getComponent(playerId, 'Equipment');
    const combat = this.ecs.getComponent(playerId, 'CombatState');
    if (!pTf || !player || !inv || !combat?.alive) {
      return { ok: false, reason: 'Cannot access market right now' };
    }

    if (mode === 'list') {
      this.syncMarketState(playerId, payload.zoneId || pTf.zoneId);
      return { ok: true };
    }

    if (!this._isNearMarketNpc(playerId)) {
      this.notifyPlayer?.(playerId, 'Move closer to a Regional Market Broker to place or claim orders.', 'warn');
      return { ok: false, reason: 'Not near a market broker' };
    }

    const cfg = this._getConfig();
    const zoneId = pTf.zoneId;
    const accountKey = this._getAccountKey(playerId);
    const now = Date.now();

    if (mode === 'sell_order' || mode === 'buy_order') {
      const check = this._isItemListable(payload.itemId);
      if (!check.ok) {
        this.notifyPlayer?.(playerId, check.reason, 'warn');
        return check;
      }
      const itemId = payload.itemId;
      const qty = Math.floor(Number(payload.qty) || 0);
      const unitPrice = Math.floor(Number(payload.unitPrice) || 0);
      const minPrice = cfg.minPrice ?? 1;
      const maxPrice = cfg.maxPrice ?? 1000000;

      if (qty <= 0 || qty > 999) {
        return { ok: false, reason: 'Quantity must be between 1 and 999' };
      }
      if (unitPrice < minPrice || unitPrice > maxPrice) {
        this.notifyPlayer?.(playerId, `Unit price must be between ${minPrice} and ${maxPrice} Silver.`, 'warn');
        return { ok: false, reason: 'Invalid unit price' };
      }
      if (this._countPlayerOrders(accountKey) >= (cfg.maxOrdersPerPlayer ?? 20)) {
        this.notifyPlayer?.(playerId, `Active order cap reached (max ${cfg.maxOrdersPerPlayer ?? 20}).`, 'warn');
        return { ok: false, reason: 'Max active orders reached' };
      }

      if (mode === 'sell_order') {
        return this._placeSellOrder({
          playerId,
          player,
          accountKey,
          inv,
          equip,
          zoneId,
          itemId,
          def: check.def,
          qty,
          unitPrice,
          cfg,
          now,
        });
      }
      return this._placeBuyOrder({
        playerId,
        player,
        accountKey,
        inv,
        equip,
        zoneId,
        itemId,
        def: check.def,
        qty,
        unitPrice,
        cfg,
        now,
      });
    }

    if (mode === 'cancel') {
      const orderId = String(payload.orderId || '');
      const ord = this.worldState.state.marketOrders[orderId];
      if (!ord || ord.ownerKey !== accountKey) {
        return { ok: false, reason: 'Order not found' };
      }
      if (ord.zoneId !== zoneId) {
        this.notifyPlayer?.(playerId, `Visit ${ord.zoneId} market to cancel that regional order.`, 'warn');
        return { ok: false, reason: 'Must cancel order in its listing zone' };
      }

      const ops = [{ collection: 'worldMarketOrders', id: orderId, data: null }];
      const touchedPayouts = new Set();

      if (ord.side === 'sell' && ord.remainingQty > 0) {
        const added = addItemToContainer(inv.slots, ord.itemId, ord.remainingQty, this.registry);
        if (!added.ok) {
          this._addPayoutItem(accountKey, zoneId, ord.itemId, ord.remainingQty, touchedPayouts);
        }
      } else if (ord.side === 'buy' && ord.remainingQty > 0) {
        inv.silver = (inv.silver || 0) + ord.remainingQty * ord.unitPrice;
      }

      for (const pk of touchedPayouts) {
        ops.push({
          collection: 'worldMarketPayouts',
          id: pk,
          data: this.worldState.state.marketPayouts[pk],
        });
      }

      await this.worldState.commitBatch(ops);
      inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);

      this.worldState.recordLedgerEvent({
        kind: 'market_cancel',
        zoneId,
        orderId,
        ownerKey: accountKey,
        side: ord.side,
        itemId: ord.itemId,
        refundedQty: ord.remainingQty,
      });

      this.notifyPlayer?.(playerId, 'Market order cancelled and escrow refunded.', 'info');
      this.syncPrivateState?.(playerId);
      this.syncMarketState(playerId, zoneId);
      return { ok: true };
    }

    if (mode === 'claim') {
      const rec = this.worldState.state.marketPayouts[accountKey];
      const zp = rec?.byZone?.[zoneId];
      if (!zp || ((zp.silver || 0) <= 0 && (!zp.items || zp.items.length === 0))) {
        this.notifyPlayer?.(playerId, 'Nothing to claim at this regional market.', 'info');
        return { ok: false, reason: 'Nothing to claim' };
      }

      const claimedSilver = zp.silver || 0;
      if (claimedSilver > 0) {
        inv.silver = (inv.silver || 0) + claimedSilver;
        zp.silver = 0;
      }

      const claimedItems = [];
      const remainingItems = [];
      for (const entry of zp.items || []) {
        const added = addItemToContainer(inv.slots, entry.itemId, entry.qty, this.registry);
        if (added.ok) claimedItems.push(entry);
        else remainingItems.push(entry);
      }
      zp.items = remainingItems;

      await this.worldState.commitDoc('worldMarketPayouts', accountKey, rec);
      inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);

      const parts = [];
      if (claimedSilver > 0) parts.push(`+${claimedSilver} Silver`);
      if (claimedItems.length > 0) {
        const totalQty = claimedItems.reduce((a, b) => a + b.qty, 0);
        parts.push(`${totalQty} item${totalQty === 1 ? '' : 's'}`);
      }
      if (parts.length) {
        this.notifyPlayer?.(playerId, `Claimed ${parts.join(' and ')} from Market Escrow!`, 'success');
      }
      if (remainingItems.length) {
        this.notifyPlayer?.(playerId, 'Inventory full — remaining items stay in Market Escrow.', 'warn');
      }
      this.syncPrivateState?.(playerId);
      this.syncMarketState(playerId, zoneId);
      return { ok: true, claimedSilver, claimedItems };
    }

    return { ok: false, reason: 'Unknown market action' };
  }

  async _placeSellOrder({
    playerId,
    player,
    accountKey,
    inv,
    equip,
    zoneId,
    itemId,
    def,
    qty,
    unitPrice,
    cfg,
    now,
  }) {
    if (countItemInContainer(inv.slots, itemId) < qty) {
      this.notifyPlayer?.(playerId, `You do not have ${qty}x ${def.name} in your bag.`, 'warn');
      return { ok: false, reason: 'Insufficient items' };
    }

    // Escrow seller's items
    removeItemFromContainer(inv.slots, itemId, qty);

    const taxRate = Math.max(0, Math.min(0.25, Number(cfg.taxRate) || 0.04));
    const terrShare = Math.max(0, Math.min(0.5, Number(cfg.territoryTaxShare) || 0.25));

    // Match against resting BUY orders in same zone (highest bid first, earliest tie-break)
    const matchingBuys = Object.values(this.worldState.state.marketOrders)
      .filter(
        (o) =>
          o.side === 'buy' &&
          o.zoneId === zoneId &&
          o.itemId === itemId &&
          o.remainingQty > 0 &&
          o.unitPrice >= unitPrice &&
          o.ownerKey !== accountKey
      )
      .sort((a, b) => b.unitPrice - a.unitPrice || a.createdAt - b.createdAt);

    let remaining = qty;
    let totalFilled = 0;
    let totalNetSilver = 0;
    let totalTax = 0;
    const ops = [];
    const touchedPayouts = new Set();

    for (const buyOrd of matchingBuys) {
      if (remaining <= 0) break;
      const fillQty = Math.min(remaining, buyOrd.remainingQty);
      const execPrice = buyOrd.unitPrice;
      const gross = fillQty * execPrice;
      const tax = Math.floor(gross * taxRate);
      const net = gross - tax;

      buyOrd.remainingQty -= fillQty;
      remaining -= fillQty;
      totalFilled += fillQty;
      totalNetSilver += net;
      totalTax += tax;

      ops.push({
        collection: 'worldMarketOrders',
        id: buyOrd.id,
        data: buyOrd.remainingQty > 0 ? buyOrd : null,
      });

      this._addPayoutItem(buyOrd.ownerKey, zoneId, itemId, fillQty, touchedPayouts);
      const onlineBuyer = this._findOnlinePlayerByAccountKey(buyOrd.ownerKey);
      if (onlineBuyer) {
        this.notifyPlayer?.(
          onlineBuyer,
          `Market Buy Order filled: ${fillQty}x ${def.name} ready to claim!`,
          'success'
        );
      }

      if (tax > 0 && this.guildSystem) {
        const guildCut = Math.floor(tax * terrShare);
        if (guildCut > 0) this.guildSystem.creditTerritoryTax(zoneId, guildCut);
      }

      this.worldState.recordLedgerEvent({
        kind: 'market_fill',
        zoneId,
        itemId,
        qty: fillQty,
        unitPrice: execPrice,
        grossSilver: gross,
        taxSilver: tax,
        sellerKey: accountKey,
        buyerKey: buyOrd.ownerKey,
      });
    }

    if (totalNetSilver > 0) {
      inv.silver = (inv.silver || 0) + totalNetSilver;
    }

    let orderId = null;
    if (remaining > 0) {
      orderId = `ord_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const resting = {
        id: orderId,
        side: 'sell',
        zoneId,
        itemId,
        qty,
        remainingQty: remaining,
        unitPrice,
        ownerKey: accountKey,
        ownerName: player.name,
        createdAt: now,
        expiresAt: now + (cfg.orderExpiryMs ?? 604800000),
      };
      ops.push({ collection: 'worldMarketOrders', id: orderId, data: resting });
    }

    for (const pk of touchedPayouts) {
      ops.push({
        collection: 'worldMarketPayouts',
        id: pk,
        data: this.worldState.state.marketPayouts[pk],
      });
    }

    await this.worldState.commitBatch(ops);
    inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);

    if (totalFilled > 0 && remaining === 0) {
      this.notifyPlayer?.(
        playerId,
        `Sold ${totalFilled}x ${def.name} instantly for +${totalNetSilver} Silver (${totalTax} tax)!`,
        'success'
      );
    } else if (totalFilled > 0) {
      this.notifyPlayer?.(
        playerId,
        `Filled ${totalFilled}x (+${totalNetSilver} Ag) and listed ${remaining}x ${def.name} @ ${unitPrice} Ag.`,
        'success'
      );
    } else {
      this.notifyPlayer?.(
        playerId,
        `Listed Sell Order: ${remaining}x ${def.name} @ ${unitPrice} Silver each.`,
        'info'
      );
    }

    this.syncPrivateState?.(playerId);
    this.syncMarketState(playerId, zoneId);
    return { ok: true, orderId, filledQty: totalFilled, remainingQty: remaining, netSilver: totalNetSilver, taxSilver: totalTax };
  }

  async _placeBuyOrder({
    playerId,
    player,
    accountKey,
    inv,
    equip,
    zoneId,
    itemId,
    def,
    qty,
    unitPrice,
    cfg,
    now,
  }) {
    const totalEscrow = qty * unitPrice;
    if ((inv.silver || 0) < totalEscrow) {
      this.notifyPlayer?.(playerId, `Requires ${totalEscrow} Silver escrow (have ${inv.silver || 0}).`, 'warn');
      return { ok: false, reason: 'Insufficient Silver' };
    }

    inv.silver -= totalEscrow;

    const taxRate = Math.max(0, Math.min(0.25, Number(cfg.taxRate) || 0.04));
    const terrShare = Math.max(0, Math.min(0.5, Number(cfg.territoryTaxShare) || 0.25));

    // Match against resting SELL orders in same zone (lowest ask first, earliest tie-break)
    const matchingSells = Object.values(this.worldState.state.marketOrders)
      .filter(
        (o) =>
          o.side === 'sell' &&
          o.zoneId === zoneId &&
          o.itemId === itemId &&
          o.remainingQty > 0 &&
          o.unitPrice <= unitPrice &&
          o.ownerKey !== accountKey
      )
      .sort((a, b) => a.unitPrice - b.unitPrice || a.createdAt - b.createdAt);

    let remaining = qty;
    let totalFilled = 0;
    let totalSpent = 0;
    let priceSavings = 0;
    const ops = [];
    const touchedPayouts = new Set();

    for (const sellOrd of matchingSells) {
      if (remaining <= 0) break;
      const fillQty = Math.min(remaining, sellOrd.remainingQty);
      const execPrice = sellOrd.unitPrice;
      const gross = fillQty * execPrice;
      const tax = Math.floor(gross * taxRate);
      const sellerNet = gross - tax;

      sellOrd.remainingQty -= fillQty;
      remaining -= fillQty;
      totalFilled += fillQty;
      totalSpent += gross;
      priceSavings += (unitPrice - execPrice) * fillQty;

      ops.push({
        collection: 'worldMarketOrders',
        id: sellOrd.id,
        data: sellOrd.remainingQty > 0 ? sellOrd : null,
      });

      this._addPayoutSilver(sellOrd.ownerKey, zoneId, sellerNet, touchedPayouts);
      const onlineSeller = this._findOnlinePlayerByAccountKey(sellOrd.ownerKey);
      if (onlineSeller) {
        this.notifyPlayer?.(
          onlineSeller,
          `Market Sell Order filled: +${sellerNet} Silver ready to claim!`,
          'success'
        );
      }

      if (tax > 0 && this.guildSystem) {
        const guildCut = Math.floor(tax * terrShare);
        if (guildCut > 0) this.guildSystem.creditTerritoryTax(zoneId, guildCut);
      }

      const added = addItemToContainer(inv.slots, itemId, fillQty, this.registry);
      if (!added.ok) {
        this._addPayoutItem(accountKey, zoneId, itemId, fillQty, touchedPayouts);
      }

      this.worldState.recordLedgerEvent({
        kind: 'market_fill',
        zoneId,
        itemId,
        qty: fillQty,
        unitPrice: execPrice,
        grossSilver: gross,
        taxSilver: tax,
        sellerKey: sellOrd.ownerKey,
        buyerKey: accountKey,
      });
    }

    if (priceSavings > 0) {
      inv.silver += priceSavings;
    }

    let orderId = null;
    if (remaining > 0) {
      orderId = `ord_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const resting = {
        id: orderId,
        side: 'buy',
        zoneId,
        itemId,
        qty,
        remainingQty: remaining,
        unitPrice,
        ownerKey: accountKey,
        ownerName: player.name,
        createdAt: now,
        expiresAt: now + (cfg.orderExpiryMs ?? 604800000),
      };
      ops.push({ collection: 'worldMarketOrders', id: orderId, data: resting });
    }

    for (const pk of touchedPayouts) {
      ops.push({
        collection: 'worldMarketPayouts',
        id: pk,
        data: this.worldState.state.marketPayouts[pk],
      });
    }

    await this.worldState.commitBatch(ops);
    inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);

    if (totalFilled > 0 && remaining === 0) {
      this.notifyPlayer?.(
        playerId,
        `Bought ${totalFilled}x ${def.name} for ${totalSpent} Silver!`,
        'success'
      );
    } else if (totalFilled > 0) {
      this.notifyPlayer?.(
        playerId,
        `Bought ${totalFilled}x ${def.name} and placed Buy Order for ${remaining}x @ ${unitPrice} Ag.`,
        'success'
      );
    } else {
      this.notifyPlayer?.(
        playerId,
        `Placed Buy Order: ${remaining}x ${def.name} @ ${unitPrice} Silver each.`,
        'info'
      );
    }

    this.syncPrivateState?.(playerId);
    this.syncMarketState(playerId, zoneId);
    return { ok: true, orderId, filledQty: totalFilled, remainingQty: remaining, spentSilver: totalSpent };
  }
}

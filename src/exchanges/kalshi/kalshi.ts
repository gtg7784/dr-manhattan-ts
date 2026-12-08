import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { Exchange, type ExchangeConfig } from '../../core/exchange.js';
import {
  AuthenticationError,
  ExchangeError,
  InvalidOrder,
  MarketNotFound,
  NetworkError,
} from '../../errors/index.js';
import {
  type CreateOrderParams,
  type FetchMarketsParams,
  type Market,
  type Order,
  type Orderbook,
  OrderSide,
  OrderStatus,
  type Position,
  type PriceLevel,
} from '../../types/index.js';

const BASE_URL = 'https://api.elections.kalshi.com/trade-api/v2';
const DEMO_URL = 'https://demo-api.kalshi.co/trade-api/v2';

export interface KalshiConfig extends ExchangeConfig {
  /** API key ID (the public key identifier) */
  apiKeyId?: string;
  /** Path to RSA private key PEM file */
  privateKeyPath?: string;
  /** RSA private key PEM content (alternative to path) */
  privateKeyPem?: string;
  /** Use demo environment */
  demo?: boolean;
  /** Custom API URL */
  apiUrl?: string;
}

interface KalshiAuth {
  sign(timestampMs: number, method: string, path: string): string;
}

function createAuth(privateKeyPem: string): KalshiAuth {
  const privateKey = crypto.createPrivateKey(privateKeyPem);

  return {
    sign(timestampMs: number, method: string, path: string): string {
      // Strip query parameters before signing (per Kalshi docs)
      const pathWithoutQuery = path.split('?')[0];
      const message = `${timestampMs}${method.toUpperCase()}${pathWithoutQuery}`;

      // Sign with RSA-PSS + SHA256 (salt length = digest length = 32 for SHA256)
      const signature = crypto.sign('sha256', Buffer.from(message), {
        key: privateKey,
        padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
        saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
      });

      return signature.toString('base64');
    },
  };
}

/** Parse a Kalshi fixed-point string (`*_dollars` price or `*_fp` count) */
function parseFixedPoint(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseFloat(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

interface RawMarket {
  ticker?: string;
  title?: string;
  subtitle?: string;
  rules_primary?: string;
  yes_ask_dollars?: string;
  yes_bid_dollars?: string;
  last_price_dollars?: string;
  volume_fp?: string;
  open_interest_fp?: string;
  price_ranges?: Array<{ start: string; end: string; step: string }>;
  close_time?: string;
  expiration_time?: string;
  status?: string;
  result?: string;
  event_ticker?: string;
  category?: string;
  [key: string]: unknown;
}

interface RawOrder {
  order_id?: string;
  ticker?: string;
  action?: string;
  side?: string;
  outcome_side?: string;
  status?: string;
  yes_price_dollars?: string;
  no_price_dollars?: string;
  initial_count_fp?: string;
  remaining_count_fp?: string;
  fill_count_fp?: string;
  created_time?: string;
  last_update_time?: string;
  [key: string]: unknown;
}

interface RawPosition {
  ticker?: string;
  position_fp?: string;
  market_exposure_dollars?: string;
  realized_pnl_dollars?: string;
  total_traded_dollars?: string;
  [key: string]: unknown;
}

export class Kalshi extends Exchange {
  readonly id = 'kalshi';
  readonly name = 'Kalshi';

  private readonly apiUrl: string;
  private readonly apiKeyId: string | null;
  private auth: KalshiAuth | null = null;

  constructor(config: KalshiConfig = {}) {
    super(config);

    this.apiUrl = config.apiUrl ?? (config.demo ? DEMO_URL : BASE_URL);
    this.apiKeyId = config.apiKeyId ?? null;

    if (config.apiKeyId) {
      if (config.privateKeyPath) {
        const pem = fs.readFileSync(config.privateKeyPath, 'utf-8');
        this.auth = createAuth(pem);
      } else if (config.privateKeyPem) {
        this.auth = createAuth(config.privateKeyPem);
      }
    }
  }

  private isAuthenticated(): boolean {
    return this.apiKeyId !== null && this.auth !== null;
  }

  private ensureAuth(): void {
    if (!this.isAuthenticated()) {
      throw new AuthenticationError('Kalshi requires apiKeyId and privateKey for this operation');
    }
  }

  private async request<T>(
    method: string,
    path: string,
    body?: Record<string, unknown>
  ): Promise<T> {
    const url = `${this.apiUrl}${path}`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };

    if (this.isAuthenticated() && this.auth && this.apiKeyId) {
      const timestampMs = Date.now();
      // Kalshi signs the full request path including the /trade-api/v2 prefix
      const signature = this.auth.sign(timestampMs, method, new URL(url).pathname);

      headers['KALSHI-ACCESS-KEY'] = this.apiKeyId;
      headers['KALSHI-ACCESS-SIGNATURE'] = signature;
      headers['KALSHI-ACCESS-TIMESTAMP'] = timestampMs.toString();
    }

    const fetchOptions: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(this.timeout),
    };

    if (body && (method === 'POST' || method === 'PUT')) {
      fetchOptions.body = JSON.stringify(body);
    }

    const response = await fetch(url, fetchOptions);

    if (response.status === 429) {
      throw new NetworkError('Rate limited');
    }

    if (response.status === 401 || response.status === 403) {
      const msg = await response.text();
      throw new AuthenticationError(`Authentication failed: ${msg}`);
    }

    if (response.status === 404) {
      throw new ExchangeError(`Resource not found: ${path}`);
    }

    if (!response.ok) {
      const msg = await response.text();
      throw new NetworkError(`HTTP ${response.status}: ${msg}`);
    }

    return response.json() as Promise<T>;
  }

  private parseMarket(data: RawMarket): Market | null {
    const ticker = data.ticker;
    if (!ticker) return null;

    const question = data.title ?? '';
    const outcomes = ['Yes', 'No'];

    // Kalshi prices are fixed-point dollar strings; 0 and 1 mean there is no quote
    const yesPrice = [data.yes_ask_dollars, data.yes_bid_dollars, data.last_price_dollars]
      .map(parseFixedPoint)
      .find((price): price is number => price !== undefined && price > 0 && price < 1);

    const prices: Record<string, number> = {};
    if (yesPrice !== undefined) {
      prices.Yes = yesPrice;
      prices.No = 1 - yesPrice;
    }

    const volume = parseFixedPoint(data.volume_fp) ?? 0;
    const liquidity = parseFixedPoint(data.open_interest_fp) ?? 0;

    let closeTime: Date | undefined;
    const closeTimeStr = data.close_time ?? data.expiration_time;
    if (closeTimeStr) {
      const parsed = this.parseDateTime(closeTimeStr);
      if (parsed) closeTime = parsed;
    }

    const description = data.subtitle ?? data.rules_primary ?? '';

    // Valid prices follow the market's price_ranges grid; use its finest step
    const steps = (data.price_ranges ?? [])
      .map((range) => parseFixedPoint(range.step))
      .filter((step): step is number => step !== undefined && step > 0);
    const tickSize = steps.length > 0 ? Math.min(...steps) : 0.01;

    const status = (data.status ?? '').toLowerCase();
    // Unresolved markets report an empty result string
    const closed =
      status === 'closed' || status === 'determined' || status === 'finalized' || !!data.result;

    return {
      id: ticker,
      question,
      outcomes,
      closeTime,
      volume,
      liquidity,
      prices,
      tickSize,
      description,
      metadata: {
        ...data,
        ticker,
        eventTicker: data.event_ticker,
        closed,
      },
    };
  }

  private parseOrder(data: RawOrder): Order {
    const orderId = data.order_id ?? '';
    const marketId = data.ticker ?? '';

    // Kalshi uses 'action' for buy/sell and 'side' for yes/no
    const action = (data.action ?? 'buy').toLowerCase();
    const side = action === 'buy' ? OrderSide.BUY : OrderSide.SELL;

    const outcomeSide = (data.side ?? data.outcome_side ?? 'yes').toLowerCase();
    const outcome = outcomeSide === 'yes' ? 'Yes' : 'No';

    const statusStr = (data.status ?? 'resting').toLowerCase();
    let status: OrderStatus;
    switch (statusStr) {
      case 'resting':
      case 'active':
      case 'pending':
        status = OrderStatus.OPEN;
        break;
      case 'executed':
      case 'filled':
        status = OrderStatus.FILLED;
        break;
      case 'canceled':
      case 'cancelled':
        status = OrderStatus.CANCELLED;
        break;
      case 'partial':
        status = OrderStatus.PARTIALLY_FILLED;
        break;
      default:
        status = OrderStatus.OPEN;
    }

    const price =
      parseFixedPoint(outcome === 'Yes' ? data.yes_price_dollars : data.no_price_dollars) ?? 0;

    const size = parseFixedPoint(data.initial_count_fp) ?? 0;
    const filled = parseFixedPoint(data.fill_count_fp) ?? 0;

    let createdAt = new Date();
    if (data.created_time) {
      const parsed = this.parseDateTime(data.created_time);
      if (parsed) createdAt = parsed;
    }

    let updatedAt: Date | undefined;
    if (data.last_update_time) {
      updatedAt = this.parseDateTime(data.last_update_time);
    }

    return {
      id: orderId,
      marketId,
      outcome,
      side,
      price,
      size,
      filled,
      status,
      createdAt,
      updatedAt,
    };
  }

  private parsePosition(data: RawPosition): Position {
    const marketId = data.ticker ?? '';

    // Kalshi position: positive = Yes, negative = No
    const positionValue = parseFixedPoint(data.position_fp) ?? 0;
    const outcome = positionValue >= 0 ? 'Yes' : 'No';
    const size = Math.abs(positionValue);

    // Kalshi doesn't provide average price directly in positions
    const averagePrice = 0;
    const currentPrice = 0;

    return {
      marketId,
      outcome,
      size,
      averagePrice,
      currentPrice,
    };
  }

  async fetchMarkets(params?: FetchMarketsParams): Promise<Market[]> {
    return this.withRetry(async () => {
      const limit = params?.limit ?? 100;
      let endpoint = `/markets?limit=${Math.min(limit, 200)}`;

      if (params?.active !== false) {
        endpoint += '&status=open';
      }

      interface MarketsResponse {
        markets: RawMarket[];
        cursor?: string;
      }

      const response = await this.request<MarketsResponse>('GET', endpoint);
      const markets = response.markets ?? [];

      return markets.map((m) => this.parseMarket(m)).filter((m): m is Market => m !== null);
    });
  }

  async fetchMarket(marketId: string): Promise<Market> {
    return this.withRetry(async () => {
      interface MarketResponse {
        market: RawMarket;
      }

      try {
        const response = await this.request<MarketResponse>('GET', `/markets/${marketId}`);
        const market = this.parseMarket(response.market);

        if (!market) {
          throw new MarketNotFound(`Market ${marketId} not found`);
        }

        return market;
      } catch (error) {
        if (error instanceof ExchangeError && error.message.includes('not found')) {
          throw new MarketNotFound(`Market ${marketId} not found`);
        }
        throw error;
      }
    });
  }

  async fetchOrderbook(ticker: string): Promise<Orderbook> {
    this.ensureAuth();

    return this.withRetry(async () => {
      // Levels are [price_dollars, count_fp] string pairs
      interface OrderbookResponse {
        orderbook_fp: {
          yes_dollars: Array<[string, string]>;
          no_dollars: Array<[string, string]>;
        };
      }

      const response = await this.request<OrderbookResponse>('GET', `/markets/${ticker}/orderbook`);

      const bids: PriceLevel[] = [];
      const asks: PriceLevel[] = [];

      // Yes side becomes bids
      for (const [priceDollars, count] of response.orderbook_fp.yes_dollars) {
        bids.push([Number.parseFloat(priceDollars), Number.parseFloat(count)]);
      }

      // No side becomes asks (inverted)
      for (const [priceDollars, count] of response.orderbook_fp.no_dollars) {
        asks.push([1 - Number.parseFloat(priceDollars), Number.parseFloat(count)]);
      }

      // Sort: bids descending, asks ascending
      bids.sort((a, b) => b[0] - a[0]);
      asks.sort((a, b) => a[0] - b[0]);

      return {
        bids,
        asks,
        timestamp: Date.now(),
        assetId: ticker,
        marketId: ticker,
      };
    });
  }

  async createOrder(params: CreateOrderParams): Promise<Order> {
    this.ensureAuth();

    if (params.price <= 0 || params.price >= 1) {
      throw new InvalidOrder('Price must be between 0 and 1');
    }

    const outcome = params.outcome.toLowerCase();
    if (outcome !== 'yes' && outcome !== 'no') {
      throw new InvalidOrder("Outcome must be 'Yes' or 'No'");
    }

    return this.withRetry(async () => {
      // V2 orders are quoted on the YES book: buying NO is selling YES at (1 - price)
      const isYes = outcome === 'yes';
      const isBuy = params.side === OrderSide.BUY;
      const yesPrice = isYes ? params.price : 1 - params.price;
      const count = Math.floor(params.size);

      interface CreateOrderRequest {
        ticker: string;
        side: 'bid' | 'ask';
        count: string;
        price: string;
        time_in_force: string;
        self_trade_prevention_type: string;
      }

      const body: CreateOrderRequest = {
        ticker: params.marketId,
        side: isBuy === isYes ? 'bid' : 'ask',
        count: count.toFixed(2),
        price: yesPrice.toFixed(4),
        time_in_force: 'good_till_canceled',
        self_trade_prevention_type: 'taker_at_cross',
      };

      interface CreateOrderResponse {
        order_id: string;
        fill_count: string;
        remaining_count: string;
        ts_ms: number;
      }

      const response = await this.request<CreateOrderResponse>(
        'POST',
        '/portfolio/events/orders',
        body as unknown as Record<string, unknown>
      );

      const filled = Number.parseFloat(response.fill_count);
      const remaining = Number.parseFloat(response.remaining_count);

      let status: OrderStatus;
      if (remaining > 0) {
        status = filled > 0 ? OrderStatus.PARTIALLY_FILLED : OrderStatus.OPEN;
      } else {
        status = filled > 0 ? OrderStatus.FILLED : OrderStatus.CANCELLED;
      }

      return {
        id: response.order_id,
        marketId: params.marketId,
        outcome: isYes ? 'Yes' : 'No',
        side: params.side,
        price: params.price,
        size: count,
        filled,
        status,
        createdAt: new Date(response.ts_ms),
      };
    });
  }

  async cancelOrder(orderId: string, _marketId?: string): Promise<Order> {
    this.ensureAuth();

    return this.withRetry(async () => {
      interface OrderResponse {
        order: RawOrder;
      }

      interface CancelOrderResponse {
        order_id: string;
        reduced_by: string;
      }

      // V2 cancel returns no order object, so read the order first
      const { order } = await this.request<OrderResponse>('GET', `/portfolio/orders/${orderId}`);

      // market_ticker auto-routes the cancel to the order's exchange shard
      await this.request<CancelOrderResponse>(
        'DELETE',
        `/portfolio/events/orders/${orderId}?market_ticker=${order.ticker ?? ''}`
      );

      return { ...this.parseOrder(order), status: OrderStatus.CANCELLED };
    });
  }

  async fetchOrder(orderId: string, _marketId?: string): Promise<Order> {
    this.ensureAuth();

    return this.withRetry(async () => {
      interface OrderResponse {
        order: RawOrder;
      }

      const response = await this.request<OrderResponse>('GET', `/portfolio/orders/${orderId}`);
      return this.parseOrder(response.order);
    });
  }

  async fetchOpenOrders(marketId?: string): Promise<Order[]> {
    this.ensureAuth();

    return this.withRetry(async () => {
      interface OrdersResponse {
        orders: RawOrder[];
      }

      let endpoint = '/portfolio/orders?status=resting';
      if (marketId) {
        endpoint += `&ticker=${marketId}`;
      }

      const response = await this.request<OrdersResponse>('GET', endpoint);
      return (response.orders ?? []).map((o) => this.parseOrder(o));
    });
  }

  async fetchPositions(marketId?: string): Promise<Position[]> {
    this.ensureAuth();

    return this.withRetry(async () => {
      interface PositionsResponse {
        market_positions: RawPosition[];
      }

      let endpoint = '/portfolio/positions';
      if (marketId) {
        endpoint += `?ticker=${marketId}`;
      }

      const response = await this.request<PositionsResponse>('GET', endpoint);
      const positions = (response.market_positions ?? [])
        .map((p) => this.parsePosition(p))
        .filter((p) => p.size > 0);

      return positions;
    });
  }

  async fetchBalance(): Promise<Record<string, number>> {
    this.ensureAuth();

    return this.withRetry(async () => {
      interface BalanceResponse {
        balance: number;
        available_balance?: number;
      }

      const response = await this.request<BalanceResponse>('GET', '/portfolio/balance');

      // Kalshi balance is in cents, convert to dollars
      const balance = (response.available_balance ?? response.balance ?? 0) / 100;

      return { USD: balance };
    });
  }

  override describe() {
    return {
      id: this.id,
      name: this.name,
      has: {
        fetchMarkets: true,
        fetchMarket: true,
        createOrder: true,
        cancelOrder: true,
        fetchOrder: true,
        fetchOpenOrders: true,
        fetchPositions: true,
        fetchBalance: true,
        websocket: false,
      },
    };
  }
}

import * as crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Kalshi, OrderSide, OrderStatus } from '../src/index.js';

const BASE_URL = 'https://api.elections.kalshi.com/trade-api/v2';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const jsonResponse = (body: unknown, status = 200) => ({
  ok: true,
  status,
  json: async () => body,
});

const createRawMarket = (overrides: Record<string, unknown> = {}) => ({
  ticker: 'KXHIGHNY-24JAN01-T60',
  event_ticker: 'KXHIGHNY-24JAN01',
  title: 'Will the high in NYC be above 60?',
  status: 'active',
  result: '',
  close_time: '2030-01-01T00:00:00Z',
  yes_bid_dollars: '0.4100',
  yes_ask_dollars: '0.4200',
  last_price_dollars: '0.4150',
  volume_fp: '1234.00',
  open_interest_fp: '567.50',
  price_ranges: [
    { start: '0.0000', end: '0.1000', step: '0.0010' },
    { start: '0.1000', end: '0.9000', step: '0.0100' },
    { start: '0.9000', end: '1.0000', step: '0.0010' },
  ],
  ...overrides,
});

describe('Kalshi with mocked fetch', () => {
  let kalshi: Kalshi;
  let originalFetch: typeof fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    kalshi = new Kalshi({ apiKeyId: 'key-id', privateKeyPem: privateKey, maxRetries: 0 });
    originalFetch = global.fetch;
    fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  describe('fetchMarket', () => {
    it('should parse fixed-point dollar and count fields', async () => {
      // #given
      fetchMock.mockResolvedValueOnce(jsonResponse({ market: createRawMarket() }));

      // #when
      const market = await kalshi.fetchMarket('KXHIGHNY-24JAN01-T60');

      // #then
      expect(market.prices.Yes).toBeCloseTo(0.42);
      expect(market.prices.No).toBeCloseTo(0.58);
      expect(market.volume).toBe(1234);
      expect(market.liquidity).toBe(567.5);
      expect(market.tickSize).toBe(0.001);
      expect(market.metadata.closed).toBe(false);
    });

    it('should leave prices empty instead of defaulting to 0.50 when there is no quote', async () => {
      // #given
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          market: createRawMarket({
            yes_bid_dollars: '0.0000',
            yes_ask_dollars: '1.0000',
            last_price_dollars: '0.0000',
          }),
        })
      );

      // #when
      const market = await kalshi.fetchMarket('KXHIGHNY-24JAN01-T60');

      // #then
      expect(market.prices).toEqual({});
    });

    it('should mark a market with a result as closed', async () => {
      // #given
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ market: createRawMarket({ status: 'finalized', result: 'yes' }) })
      );

      // #when
      const market = await kalshi.fetchMarket('KXHIGHNY-24JAN01-T60');

      // #then
      expect(market.metadata.closed).toBe(true);
    });
  });

  describe('fetchOrderbook', () => {
    it('should parse orderbook_fp levels into sorted bids and inverted asks', async () => {
      // #given
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          orderbook_fp: {
            yes_dollars: [
              ['0.4000', '5.00'],
              ['0.4200', '13.00'],
            ],
            no_dollars: [
              ['0.5000', '2.50'],
              ['0.5600', '17.00'],
            ],
          },
        })
      );

      // #when
      const orderbook = await kalshi.fetchOrderbook('KXHIGHNY-24JAN01-T60');

      // #then
      expect(orderbook.bids).toEqual([
        [0.42, 13],
        [0.4, 5],
      ]);
      expect(orderbook.asks).toHaveLength(2);
      expect(orderbook.asks[0]?.[0]).toBeCloseTo(0.44);
      expect(orderbook.asks[0]?.[1]).toBe(17);
      expect(orderbook.asks[1]?.[0]).toBeCloseTo(0.5);
      expect(orderbook.asks[1]?.[1]).toBe(2.5);
    });
  });

  describe('request signing', () => {
    it('should sign the full API path without query parameters', async () => {
      // #given
      fetchMock.mockResolvedValueOnce(jsonResponse({ orders: [] }));

      // #when
      await kalshi.fetchOpenOrders('KXHIGHNY-24JAN01-T60');

      // #then
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const headers = init.headers as Record<string, string>;
      const message = `${headers['KALSHI-ACCESS-TIMESTAMP']}GET/trade-api/v2/portfolio/orders`;
      const verified = crypto.verify(
        'sha256',
        Buffer.from(message),
        {
          key: publicKey,
          padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
          saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
        },
        Buffer.from(headers['KALSHI-ACCESS-SIGNATURE'] ?? '', 'base64')
      );
      expect(verified).toBe(true);
    });
  });

  describe('createOrder', () => {
    it('should submit a NO buy as a V2 ask on the YES book', async () => {
      // #given
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          {
            order_id: 'order-1',
            fill_count: '0.00',
            remaining_count: '10.00',
            ts_ms: 1715793600123,
          },
          201
        )
      );

      // #when
      const order = await kalshi.createOrder({
        marketId: 'KXHIGHNY-24JAN01-T60',
        outcome: 'No',
        side: OrderSide.BUY,
        price: 0.56,
        size: 10,
      });

      // #then
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${BASE_URL}/portfolio/events/orders`);
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body as string)).toEqual({
        ticker: 'KXHIGHNY-24JAN01-T60',
        side: 'ask',
        count: '10.00',
        price: '0.4400',
        time_in_force: 'good_till_canceled',
        self_trade_prevention_type: 'taker_at_cross',
      });
      expect(order).toMatchObject({
        id: 'order-1',
        outcome: 'No',
        side: OrderSide.BUY,
        price: 0.56,
        size: 10,
        filled: 0,
        status: OrderStatus.OPEN,
      });
    });

    it('should report a partially filled YES buy', async () => {
      // #given
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          {
            order_id: 'order-2',
            fill_count: '4.00',
            remaining_count: '6.00',
            ts_ms: 1715793600123,
          },
          201
        )
      );

      // #when
      const order = await kalshi.createOrder({
        marketId: 'KXHIGHNY-24JAN01-T60',
        outcome: 'Yes',
        side: OrderSide.BUY,
        price: 0.42,
        size: 10,
      });

      // #then
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string)).toMatchObject({ side: 'bid', price: '0.4200' });
      expect(order.filled).toBe(4);
      expect(order.status).toBe(OrderStatus.PARTIALLY_FILLED);
    });
  });

  describe('cancelOrder', () => {
    it('should cancel through the V2 endpoint routed by market ticker', async () => {
      // #given
      fetchMock
        .mockResolvedValueOnce(
          jsonResponse({
            order: {
              order_id: 'order-1',
              ticker: 'KXHIGHNY-24JAN01-T60',
              outcome_side: 'no',
              status: 'resting',
              yes_price_dollars: '0.4400',
              no_price_dollars: '0.5600',
              initial_count_fp: '10.00',
              remaining_count_fp: '10.00',
              fill_count_fp: '0.00',
              created_time: '2026-12-08T00:00:00Z',
            },
          })
        )
        .mockResolvedValueOnce(jsonResponse({ order_id: 'order-1', reduced_by: '10.00' }));

      // #when
      const order = await kalshi.cancelOrder('order-1');

      // #then
      const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
      expect(url).toBe(
        `${BASE_URL}/portfolio/events/orders/order-1?market_ticker=KXHIGHNY-24JAN01-T60`
      );
      expect(init.method).toBe('DELETE');
      expect(order).toMatchObject({
        id: 'order-1',
        outcome: 'No',
        price: 0.56,
        size: 10,
        status: OrderStatus.CANCELLED,
      });
    });
  });

  describe('fetchPositions', () => {
    it('should parse signed position_fp into outcome and size', async () => {
      // #given
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          market_positions: [
            { ticker: 'KXHIGHNY-24JAN01-T60', position_fp: '-3.50' },
            { ticker: 'KXHIGHNY-24JAN01-T65', position_fp: '0.00' },
          ],
          event_positions: [],
        })
      );

      // #when
      const positions = await kalshi.fetchPositions();

      // #then
      expect(positions).toEqual([
        {
          marketId: 'KXHIGHNY-24JAN01-T60',
          outcome: 'No',
          size: 3.5,
          averagePrice: 0,
          currentPrice: 0,
        },
      ]);
    });
  });
});

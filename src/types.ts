export type MediaKind = 'buy' | 'liquidity' | 'burn';
export type MediaType = 'photo' | 'animation' | 'document';

export interface MediaSetting {
  type: MediaType;
  /** Telegram file_id from an uploaded photo, animation, or GIF file. */
  fileId?: string;
  /** Public image or GIF URL from the environment. */
  url?: string;
}

export interface TokenConfig {
  issuer: string;
  currency: string;
  symbol: string;
  name: string;
  /** Optional launch supply. On-chain obligations are used when available. */
  supply?: number;
}

/** A token in the database. */
export interface TokenRow extends TokenConfig {
  id: number;
  tokenUrl: string | null;
}

export interface Config {
  telegramToken: string;
  telegramApiBase: string;
  telegramChatIds: string[];
  adminUserIds: Set<string>;
  /** Optional default token from the environment. Groups can add more with /addtoken. */
  envToken: TokenConfig | null;
  envTokenUrl: string | null;
  /** XRPL JSON-RPC servers, tried in order. */
  xrplRpcUrls: string[];
  /** XRPL WebSocket servers, tried in order. */
  xrplWssUrls: string[];
  explorerUrl: string;
  dbPath: string;
  /** Path to the JPEG logo that is uploaded once as the bot profile photo. */
  botLogoPath: string;
  metricsTtlMs: number;
  /** Default minimum buy size for alerts, used when a chat has no own value. */
  minBuyAlertXrp: number;
  sellAlerts: boolean;
  maxBackfillLedgers: number;
  /** How often the bot refreshes the list of watched token accounts. */
  watchRefreshMs: number;
  defaultMedia: Record<MediaKind, MediaSetting | null>;
  defaultEmoji: Record<MediaKind, string>;
  burnAddresses: string[];
}

/** Explorer URL and token links used to render one chat's alert for one token. */
export interface ViewConfig {
  explorerUrl: string;
  token: TokenConfig;
  tokenUrl: string | null;
  telegramUrl: string | null;
  xUrl: string | null;
}

export interface ChatRow {
  chat_id: string;
  title: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
}

export interface ChatTokenRow {
  chat_id: string;
  token_id: number;
  enabled: number;
  created_at: string;
  updated_at: string;
}

export interface HolderRow {
  account: string;
  balance: number;
  percent: number;
}

export interface TokenMetrics {
  priceXrp: number | null;
  /** USD value of 1 XRP, from the XRPL RLUSD order book. */
  xrpUsd: number | null;
  priceSource: 'amm' | 'dex' | 'last_trade' | 'none';
  supply: number;
  marketCapXrp: number | null;
  volume24hXrp: number;
  holders: number | null;
  trustLines: number | null;
  liquidityXrp: number | null;
  liquidityToken: number | null;
  ammAccount: string | null;
  burnedTracked: number;
  topHolders: HolderRow[];
  updatedAt: string;
}

export interface AmmInfo {
  account: string;
  xrpDrops: number;
  xrp: number;
  tokenReserve: number;
  tradingFee: number;
}

/* ---------- XRPL transaction data ---------- */

export type XrplAmount =
  | string
  | {
      currency: string;
      issuer: string;
      value: string;
    };

export type JsonObject = Record<string, any>;

export interface LedgerNode {
  LedgerEntryType?: string;
  LedgerIndex?: string;
  PreviousFields?: JsonObject;
  FinalFields?: JsonObject;
  NewFields?: JsonObject;
}

export interface AffectedNode {
  CreatedNode?: LedgerNode;
  ModifiedNode?: LedgerNode;
  DeletedNode?: LedgerNode;
}

export interface XrplTransactionMeta {
  TransactionResult?: string;
  AffectedNodes?: AffectedNode[];
  delivered_amount?: XrplAmount;
  [key: string]: any;
}

export interface XrplTransaction {
  hash?: string;
  TransactionType?: string;
  Account?: string;
  Fee?: string;
  Destination?: string;
  Amount?: XrplAmount;
  TakerGets?: XrplAmount;
  TakerPays?: XrplAmount;
  Asset?: { currency: string; issuer?: string };
  Asset2?: { currency: string; issuer?: string };
  Flags?: number;
  date?: number;
  ledger_index?: number;
  validated?: boolean;
  meta?: XrplTransactionMeta;
  [key: string]: any;
}

export type TradeSource = 'amm' | 'dex' | 'amm+dex';

export interface BuyEvent {
  kind: 'buy';
  txHash: string;
  ledgerIndex: number;
  timestampMs: number;
  account: string;
  tokenAmount: number;
  xrpAmount: number;
  priceXrp: number;
  source: TradeSource;
  /** True when the buyer had no token balance before this trade. */
  newHolder: boolean;
}

export interface SellEvent {
  kind: 'sell';
  txHash: string;
  ledgerIndex: number;
  timestampMs: number;
  account: string;
  tokenAmount: number;
  xrpAmount: number;
  priceXrp: number;
  source: TradeSource;
}

export interface LiquidityEvent {
  kind: 'liquidity';
  txHash: string;
  ledgerIndex: number;
  timestampMs: number;
  account: string;
  xrpAdded: number;
  tokenAdded: number;
  eventType: 'create' | 'add';
}

export interface BurnEvent {
  kind: 'burn';
  txHash: string;
  ledgerIndex: number;
  timestampMs: number;
  account: string;
  tokenAmount: number;
}

export type TokenEvent = BuyEvent | SellEvent | LiquidityEvent | BurnEvent;

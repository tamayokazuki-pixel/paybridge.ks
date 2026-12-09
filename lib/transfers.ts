export type BankOption = {
  id: string;
  name: string;
  routingNumber: string;
  isInternal?: boolean;
};

export const SUPPORTED_BANKS: BankOption[] = [
  { id: "paybridge", name: "PayBridge Bank (Internal / Instant)", routingNumber: "021000021", isInternal: true },
  { id: "chase", name: "JPMorgan Chase Bank", routingNumber: "021000021" },
  { id: "bofa", name: "Bank of America", routingNumber: "026009593" },
  { id: "wells_fargo", name: "Wells Fargo Bank", routingNumber: "121000248" },
  { id: "citibank", name: "Citibank, N.A.", routingNumber: "021000089" },
  { id: "capital_one", name: "Capital One", routingNumber: "051405515" },
  { id: "us_bank", name: "U.S. Bank", routingNumber: "091000022" },
  { id: "pnc", name: "PNC Bank", routingNumber: "043000096" },
  { id: "truist", name: "Truist Financial", routingNumber: "061000104" },
  { id: "other", name: "Other Commercial Bank", routingNumber: "" }
];

export type InterbankTransfer = {
  id: string;
  sender_id: string;
  recipient_id?: string | null;
  sender_transaction_id?: string;
  recipient_transaction_id?: string | null;
  bank_name: string;
  routing_number?: string | null;
  swift_bic?: string | null;
  account_number: string;
  account_name: string;
  amount: number;
  fee?: number;
  transfer_type: "instant" | "standard" | "wire" | "ach";
  reference: string;
  note?: string | null;
  status: "pending" | "completed" | "rejected";
  created_at: string;
};

export type TransferSpeedKey = "instant" | "ach" | "wire";

export type TransferSpeedOption = {
  key: TransferSpeedKey;
  label: string;
  speed: string;
  fee: number;
  displayText: string;
};

export const TRANSFER_SPEEDS: Record<TransferSpeedKey, TransferSpeedOption> = {
  instant: {
    key: "instant",
    label: "Instant Interbank",
    speed: "1 month",
    fee: 2.50,
    displayText: "Instant Interbank (1 month · $2.50 fee)"
  },
  ach: {
    key: "ach",
    label: "Standard ACH",
    speed: "1 month",
    fee: 0.00,
    displayText: "Standard ACH (1 month · Free)"
  },
  wire: {
    key: "wire",
    label: "Domestic Wire",
    speed: "1 month",
    fee: 15.00,
    displayText: "Domestic Wire (1 month · $15.00 fee)"
  }
};

/**
 * Returns the estimated delivery speed for a transfer.
 * Internal PayBridge user-to-user transfers are immediate.
 * Transfers to other commercial banks take 1 month no matter the transfer speed fee.
 */
export function getTransferDeliveryTime(transferType?: string, isInternal: boolean = false): string {
  if (isInternal) {
    return "Immediate";
  }
  return "1 month";
}

export function getTransferSpeed(transferType?: string, isInternal: boolean = false): string {
  return getTransferDeliveryTime(transferType, isInternal);
}

/**
 * Returns the fee associated with a transfer speed / network.
 * Internal PayBridge user-to-user transfers are free.
 */
export function getTransferFee(transferType: string, isInternal: boolean = false): number {
  if (isInternal) {
    return 0.00;
  }
  const normalized = transferType.toLowerCase().trim();
  if (normalized === "instant") return 2.50;
  if (normalized === "wire") return 15.00;
  if (normalized === "ach" || normalized === "standard") return 0.00;
  return 0.00;
}

export type RecipientProfile = {
  found: boolean;
  is_internal: boolean;
  account_id?: string;
  full_name?: string;
  username?: string;
  account_type?: string;
  bank_name: string;
  message?: string;
};

/**
 * Validates a US ABA 9-digit routing transit number using the mod 10 checksum algorithm.
 */
export function isValidAbaRouting(routing: string): boolean {
  const clean = routing.replace(/\D/g, "");
  if (clean.length !== 9) return false;
  const digits = clean.split("").map(Number);
  const checksum = (
    3 * (digits[0] + digits[3] + digits[6]) +
    7 * (digits[1] + digits[4] + digits[7]) +
    1 * (digits[2] + digits[5] + digits[8])
  ) % 10;
  return checksum === 0;
}

/**
 * Validates bank account numbers (between 4 and 24 alphanumeric digits).
 */
export function isValidAccountNumber(account: string): boolean {
  const clean = account.replace(/[\s-]/g, "");
  return /^[A-Za-z0-9]{4,24}$/.test(clean);
}

/**
 * Generates a unique traceable interbank transaction reference.
 */
export function generateTransferReference(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let random = "";
  for (let i = 0; i < 6; i += 1) {
    random += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return `ITX-${Date.now().toString(36).toUpperCase()}-${random}`;
}

/**
 * Masks an account number for security in receipt display (e.g. •••• 5678).
 */
export function maskAccountNumber(accountNumber: string): string {
  const clean = accountNumber.trim();
  if (clean.length <= 4) return clean;
  return `•••• ${clean.slice(-4)}`;
}

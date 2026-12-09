import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getCurrentUser: vi.fn(),
  createSupabaseAdminClient: vi.fn()
}));
vi.mock("@/lib/auth", () => ({ getCurrentUser: mocks.getCurrentUser }));
vi.mock("@/lib/supabase-server", () => ({ createSupabaseAdminClient: mocks.createSupabaseAdminClient }));

import { GET as lookupGET } from "@/app/api/transfers/lookup/route";
import { POST as transferPOST } from "@/app/api/transfers/interbank/route";
import { availableBalance } from "@/lib/balance";
import {
  TRANSFER_SPEEDS,
  generateTransferReference,
  getTransferDeliveryTime,
  getTransferFee,
  getTransferSpeed,
  isValidAbaRouting,
  isValidAccountNumber,
  maskAccountNumber
} from "@/lib/transfers";

const senderUser = { id: "11111111-1111-4111-8111-111111111111", email: "alice@example.com" };
const recipientUser = { id: "22222222-2222-4222-8222-222222222222", email: "bob@example.com" };

describe("interbank transfer utility helpers", () => {
  it("validates ABA routing transit numbers using mod 10 checksum", () => {
    // Valid US ABA routing numbers: Chase (021000021), Bank of America (026009593), Wells Fargo (121000248)
    expect(isValidAbaRouting("021000021")).toBe(true);
    expect(isValidAbaRouting("026009593")).toBe(true);
    expect(isValidAbaRouting("121000248")).toBe(true);

    // Invalid routing numbers
    expect(isValidAbaRouting("021000022")).toBe(false); // bad checksum
    expect(isValidAbaRouting("12345678")).toBe(false);  // too short (8 digits)
    expect(isValidAbaRouting("1234567890")).toBe(false); // too long
    expect(isValidAbaRouting("ABCDEFGHI")).toBe(false);
  });

  it("validates account numbers", () => {
    expect(isValidAccountNumber("12345678")).toBe(true);
    expect(isValidAccountNumber("PB987654")).toBe(true);
    expect(isValidAccountNumber("000123456789")).toBe(true);
    expect(isValidAccountNumber("12")).toBe(false); // too short
    expect(isValidAccountNumber("123456789012345678901234567890")).toBe(false); // > 24 chars
  });

  it("generates traceable unique transfer reference codes", () => {
    const ref1 = generateTransferReference();
    const ref2 = generateTransferReference();
    expect(ref1.startsWith("ITX-")).toBe(true);
    expect(ref2.startsWith("ITX-")).toBe(true);
    expect(ref1).not.toBe(ref2);
  });

  it("masks account numbers securely", () => {
    expect(maskAccountNumber("9876543210")).toBe("•••• 3210");
    expect(maskAccountNumber("1234")).toBe("1234");
  });

  it("calculates transfer fees accurately based on transfer speed choice", () => {
    // External transfers
    expect(getTransferFee("instant", false)).toBe(2.50);
    expect(getTransferFee("wire", false)).toBe(15.00);
    expect(getTransferFee("ach", false)).toBe(0.00);
    expect(getTransferFee("standard", false)).toBe(0.00);

    // Internal PayBridge member transfers (always free)
    expect(getTransferFee("instant", true)).toBe(0.00);
    expect(getTransferFee("wire", true)).toBe(0.00);
    expect(getTransferFee("ach", true)).toBe(0.00);

    // Verify speed options metadata
    expect(TRANSFER_SPEEDS.instant.fee).toBe(2.50);
    expect(TRANSFER_SPEEDS.wire.fee).toBe(15.00);
    expect(TRANSFER_SPEEDS.ach.fee).toBe(0.00);
  });

  it("ensures transfers to other banks take 1 month no matter the transfer speed fee", () => {
    // Delivery speed for external transfers to other banks is always 1 month
    expect(TRANSFER_SPEEDS.instant.speed).toBe("1 month");
    expect(TRANSFER_SPEEDS.ach.speed).toBe("1 month");
    expect(TRANSFER_SPEEDS.wire.speed).toBe("1 month");

    expect(TRANSFER_SPEEDS.instant.displayText).toBe("Instant Interbank (1 month · $2.50 fee)");
    expect(TRANSFER_SPEEDS.ach.displayText).toBe("Standard ACH (1 month · Free)");
    expect(TRANSFER_SPEEDS.wire.displayText).toBe("Domestic Wire (1 month · $15.00 fee)");

    // Fees remain intact according to choice
    expect(TRANSFER_SPEEDS.instant.fee).toBe(2.50);
    expect(TRANSFER_SPEEDS.ach.fee).toBe(0.00);
    expect(TRANSFER_SPEEDS.wire.fee).toBe(15.00);

    // Delivery speed helper returns "1 month" for external transfers regardless of speed choice
    expect(getTransferDeliveryTime("instant", false)).toBe("1 month");
    expect(getTransferDeliveryTime("wire", false)).toBe("1 month");
    expect(getTransferDeliveryTime("ach", false)).toBe("1 month");
    expect(getTransferDeliveryTime("standard", false)).toBe("1 month");
    expect(getTransferSpeed("instant", false)).toBe("1 month");
    expect(getTransferSpeed("wire", false)).toBe("1 month");
    expect(getTransferSpeed("ach", false)).toBe("1 month");

    // Internal transfers to PayBridge members remain immediate
    expect(getTransferDeliveryTime("instant", true)).toBe("Immediate");
    expect(getTransferSpeed("instant", true)).toBe("Immediate");
  });
});

describe("recipient lookup API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects unauthenticated requests", async () => {
    mocks.getCurrentUser.mockResolvedValue(null);
    const req = new Request("http://localhost:3000/api/transfers/lookup?query=PB123456");
    const res = await lookupGET(req);
    expect(res.status).toBe(401);
  });

  it("rejects empty lookup query", async () => {
    mocks.getCurrentUser.mockResolvedValue(senderUser);
    const req = new Request("http://localhost:3000/api/transfers/lookup?query=");
    const res = await lookupGET(req);
    expect(res.status).toBe(400);
  });

  it("finds recipient user by account ID, username, or email", async () => {
    mocks.getCurrentUser.mockResolvedValue(senderUser);
    mocks.createSupabaseAdminClient.mockReturnValue({
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          or: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              maybeSingle: async () => ({
                data: {
                  id: recipientUser.id,
                  account_id: "PB222222",
                  full_name: "Bob Builder",
                  username: "bob_builder",
                  status: "active",
                  account_type: "Personal Checking"
                },
                error: null
              })
            })
          })
        })
      })
    });

    const req = new Request("http://localhost:3000/api/transfers/lookup?query=PB222222");
    const res = await lookupGET(req);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.found).toBe(true);
    expect(data.full_name).toBe("Bob Builder");
    expect(data.account_id).toBe("PB222222");
    expect(data.bank_name).toBe("PayBridge Bank");
  });

  it("prevents looking up own account as transfer recipient", async () => {
    mocks.getCurrentUser.mockResolvedValue(senderUser);
    mocks.createSupabaseAdminClient.mockReturnValue({
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          or: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              maybeSingle: async () => ({
                data: {
                  id: senderUser.id,
                  account_id: "PB111111",
                  full_name: "Alice Sender",
                  status: "active"
                },
                error: null
              })
            })
          })
        })
      })
    });

    const req = new Request("http://localhost:3000/api/transfers/lookup?query=PB111111");
    const res = await lookupGET(req);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.found).toBe(false);
    expect(data.is_self).toBe(true);
    expect(data.message).toContain("own account");
  });

  it("warns when recipient account is suspended", async () => {
    mocks.getCurrentUser.mockResolvedValue(senderUser);
    mocks.createSupabaseAdminClient.mockReturnValue({
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          or: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              maybeSingle: async () => ({
                data: {
                  id: recipientUser.id,
                  account_id: "PB222222",
                  full_name: "Suspended User",
                  status: "suspended"
                },
                error: null
              })
            })
          })
        })
      })
    });

    const req = new Request("http://localhost:3000/api/transfers/lookup?query=PB222222");
    const res = await lookupGET(req);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.found).toBe(false);
    expect(data.is_suspended).toBe(true);
  });
});

describe("interbank transfer API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects unauthorized transfer requests", async () => {
    mocks.getCurrentUser.mockResolvedValue(null);
    const req = new Request("http://localhost:3000/api/transfers/interbank", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amount: 100, bankName: "Chase", accountNumber: "123456", accountName: "Bob" })
    });
    const res = await transferPOST(req);
    expect(res.status).toBe(401);
  });

  it("validates minimum amount and non-negative values", async () => {
    mocks.getCurrentUser.mockResolvedValue(senderUser);
    const req = new Request("http://localhost:3000/api/transfers/interbank", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amount: 0.50, bankName: "Chase", accountNumber: "123456", accountName: "Bob" })
    });
    const res = await transferPOST(req);
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("Minimum transfer amount is $1.00");
  });

  it("rejects transfer when sender has insufficient balance", async () => {
    mocks.getCurrentUser.mockResolvedValue(senderUser);
    mocks.createSupabaseAdminClient.mockReturnValue({
      from: vi.fn().mockImplementation((table: string) => {
        if (table === "users") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                maybeSingle: async () => ({ data: { status: "active" }, error: null }),
                single: async () => ({ data: { id: senderUser.id, status: "active" }, error: null })
              }),
              or: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  maybeSingle: async () => ({ data: null, error: null })
                })
              })
            })
          };
        }
        if (table === "transactions") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({
                data: [
                  { type: "deposit", status: "completed", amount: 100 },
                  { type: "withdrawal", status: "completed", amount: 80 }
                ], // available balance = $20
                error: null
              })
            })
          };
        }
        return { select: vi.fn().mockReturnThis() };
      }),
      rpc: vi.fn()
    });

    const req = new Request("http://localhost:3000/api/transfers/interbank", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        amount: 50, // exceeds $20 available
        bankName: "PayBridge Bank",
        accountNumber: "PB222222",
        accountName: "Bob"
      })
    });
    const res = await transferPOST(req);
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("Insufficient available balance");
  });

  it("validates available balance against total debit including transfer speed fee", async () => {
    mocks.getCurrentUser.mockResolvedValue(senderUser);
    mocks.createSupabaseAdminClient.mockReturnValue({
      from: vi.fn().mockImplementation((table: string) => {
        if (table === "users") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                maybeSingle: async () => ({ data: { status: "active" }, error: null }),
                single: async () => ({ data: { id: senderUser.id, status: "active" }, error: null })
              }),
              or: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  maybeSingle: async () => ({ data: null, error: null }) // External recipient
                })
              })
            })
          };
        }
        if (table === "transactions") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({
                data: [{ type: "deposit", status: "completed", amount: 110 }], // $110 available
                error: null
              })
            })
          };
        }
        return { select: vi.fn().mockReturnThis() };
      }),
      rpc: vi.fn()
    });

    // Wire transfer of $100 has a $15 fee -> total debit $115, which exceeds $110
    const req = new Request("http://localhost:3000/api/transfers/interbank", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        amount: 100,
        transferType: "wire",
        bankName: "JPMorgan Chase",
        accountNumber: "987654321",
        accountName: "External Beneficiary"
      })
    });
    const res = await transferPOST(req);
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("Insufficient available balance");
    expect(data.error).toContain("$115.00");
  });

  it("successfully processes interbank transfer via atomic RPC", async () => {
    mocks.getCurrentUser.mockResolvedValue(senderUser);
    mocks.createSupabaseAdminClient.mockReturnValue({
      from: vi.fn().mockImplementation((table: string) => {
        if (table === "users") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                maybeSingle: async () => ({ data: { status: "active" }, error: null })
              }),
              or: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  maybeSingle: async () => ({ data: { id: recipientUser.id, status: "active", full_name: "Bob Builder", account_id: "PB222222" }, error: null })
                })
              })
            })
          };
        }
        if (table === "transactions") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({
                data: [{ type: "deposit", status: "completed", amount: 1000 }],
                error: null
              })
            })
          };
        }
        return { select: vi.fn().mockReturnThis() };
      }),
      rpc: vi.fn().mockResolvedValue({
        data: {
          id: "transfer-uuid-1",
          reference: "ITX-ABC12345",
          amount: 250,
          fee: 0,
          recipient_name: "Bob Builder",
          bank_name: "PayBridge Bank",
          status: "completed",
          available_balance: 750
        },
        error: null
      })
    });

    const req = new Request("http://localhost:3000/api/transfers/interbank", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        amount: 250,
        bankName: "PayBridge Bank",
        accountNumber: "PB222222",
        accountName: "Bob Builder",
        note: "Invoice #101"
      })
    });

    const res = await transferPOST(req);
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.transfer.reference).toBe("ITX-ABC12345");
    expect(data.transfer.amount).toBe(250);
  });

  it("falls back gracefully when older RPC fails with legacy profile_id not-null constraint", async () => {
    mocks.getCurrentUser.mockResolvedValue(senderUser);
    mocks.createSupabaseAdminClient.mockReturnValue({
      from: vi.fn().mockImplementation((table: string) => {
        if (table === "users") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                maybeSingle: async () => ({ data: { id: senderUser.id, status: "active", full_name: "Alice Sender", account_id: "PB111111" }, error: null }),
                single: async () => ({ data: { id: senderUser.id, status: "active", full_name: "Alice Sender", account_id: "PB111111" }, error: null })
              }),
              or: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  maybeSingle: async () => ({
                    data: { id: recipientUser.id, status: "active", full_name: "Bob Builder", account_id: "PB222222" },
                    error: null
                  })
                })
              })
            })
          };
        }
        if (table === "transactions") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({
                data: [{ type: "deposit", status: "completed", amount: 1000 }],
                error: null
              })
            }),
            insert: vi.fn().mockReturnValue({
              select: vi.fn().mockReturnValue({
                single: async () => ({
                  data: { id: "txn-1", amount: 100, status: "completed" },
                  error: null
                })
              })
            })
          };
        }
        return {
          insert: vi.fn().mockResolvedValue({ error: null })
        };
      }),
      rpc: vi.fn().mockResolvedValue({
        data: null,
        error: {
          code: "23502",
          message: 'null value in column "profile_id" of relation "transactions" violates not-null constraint'
        }
      })
    });

    const req = new Request("http://localhost:3000/api/transfers/interbank", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        amount: 100,
        bankName: "PayBridge Bank",
        accountNumber: "PB222222",
        accountName: "Bob Builder"
      })
    });

    const res = await transferPOST(req);
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.transfer.amount).toBe(100);
  });

  it("credits recipient and debits sender accurately on balance check", () => {
    // Initial sender balance: $500 deposit
    const senderLedger = [{ type: "deposit", status: "completed", amount: 500 }];
    expect(availableBalance(senderLedger)).toBe(500);

    // Sender performs $150 transfer
    const updatedSenderLedger = [
      ...senderLedger,
      { type: "transfer", status: "completed", amount: 150 }
    ];
    expect(availableBalance(updatedSenderLedger)).toBe(350);

    // Recipient receives $150 transfer as interbank deposit
    const recipientLedger = [
      { type: "deposit", status: "completed", amount: 50 },
      { type: "deposit", status: "completed", amount: 150 }
    ];
    expect(availableBalance(recipientLedger)).toBe(200);
  });
});

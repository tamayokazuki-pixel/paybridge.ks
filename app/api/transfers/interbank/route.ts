import { NextResponse } from "next/server";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth";
import { availableBalance } from "@/lib/balance";
import { isActiveAccount } from "@/lib/cheque-server";
import { createSupabaseAdminClient } from "@/lib/supabase-server";
import { describeDbError, insertTransaction } from "@/lib/transactions";
import { generateTransferReference, getTransferFee } from "@/lib/transfers";

type RpcError = { code?: string | null; message?: string | null; details?: string | null };

const interbankTransferSchema = z.object({
  recipientIdentifier: z.string().trim().max(100).optional().or(z.literal("")),
  bankName: z.string().trim().min(2, "Bank name must be at least 2 characters.").max(100),
  accountNumber: z.string().trim().min(4, "Account number must be at least 4 digits.").max(34),
  routingNumber: z.string().trim().max(20).optional().or(z.literal("")),
  accountName: z.string().trim().min(2, "Account holder name must be at least 2 characters.").max(100),
  amount: z
    .number({ invalid_type_error: "Enter a valid transfer amount." })
    .finite("Enter a valid transfer amount.")
    .min(1.0, "Minimum transfer amount is $1.00.")
    .max(1_000_000, "Maximum single transfer is $1,000,000.00.")
    .refine((val) => /^\d+(?:\.\d{1,2})?$/.test(String(val)), "Amount can have up to 2 decimal places."),
  fee: z.number().finite().nonnegative().optional(),
  transferType: z.enum(["instant", "standard", "wire", "ach"]).default("instant"),
  note: z.string().trim().max(200).optional().or(z.literal(""))
});

function parseTransferError(error: RpcError) {
  const message = `${error.message || ""} ${error.details || ""}`;
  if (/insufficient available balance/i.test(message)) {
    return { status: 400, error: "Insufficient available balance to cover transfer amount and fee." };
  }
  if (/own account/i.test(message)) {
    return { status: 400, error: "Cannot transfer funds to your own account." };
  }
  if (/recipient account is currently inactive|suspended/i.test(message)) {
    return { status: 400, error: "Recipient account is currently inactive or unable to receive funds." };
  }
  if (/active account is required/i.test(message)) {
    return { status: 403, error: "An active account is required to transfer funds." };
  }
  return null;
}

export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const parsed = interbankTransferSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || "Invalid transfer details." }, { status: 400 });
  }
  const body = parsed.data;

  try {
    const supabase = createSupabaseAdminClient();
    if (!await isActiveAccount(supabase, user.id)) {
      return NextResponse.json({ error: "An active account is required to transfer funds." }, { status: 403 });
    }

    // Lookup recipient in PayBridge users to check if internal transfer
    const query = (body.recipientIdentifier || body.accountNumber).trim();
    const { data: recipientUser } = await supabase
      .from("users")
      .select("id, full_name, account_id, status")
      .or(`account_id.ilike.${query},username.ilike.${query},email.ilike.${query}`)
      .limit(1)
      .maybeSingle();

    if (recipientUser && recipientUser.id === user.id) {
      return NextResponse.json({ error: "Cannot transfer funds to your own account." }, { status: 400 });
    }

    if (recipientUser && recipientUser.status === "suspended") {
      return NextResponse.json({ error: "Recipient account is currently inactive or unable to receive funds." }, { status: 400 });
    }

    const isInternal = Boolean(recipientUser);
    const calculatedFee = getTransferFee(body.transferType, isInternal);
    const totalDebit = body.amount + calculatedFee;

    // Check sender available balance
    const { data: ledger, error: ledgerError } = await supabase
      .from("transactions")
      .select("amount,type,status")
      .eq("user_id", user.id);

    if (ledgerError) throw ledgerError;
    const currentBalance = availableBalance(ledger || []);
    if (totalDebit > currentBalance) {
      return NextResponse.json(
        { error: `Insufficient available balance to cover transfer amount and fee ($${totalDebit.toFixed(2)} total required).` },
        { status: 400 }
      );
    }

    // Try atomic database RPC function first
    const { data: rpcData, error: rpcError } = await supabase.rpc("execute_interbank_transfer", {
      p_sender_id: user.id,
      p_recipient_identifier: body.recipientIdentifier || body.accountNumber,
      p_bank_name: body.bankName,
      p_account_number: body.accountNumber,
      p_routing_number: body.routingNumber || null,
      p_account_name: body.accountName,
      p_amount: body.amount,
      p_note: body.note || null,
      p_transfer_type: body.transferType,
      p_fee: calculatedFee
    });

    if (!rpcError && rpcData) {
      return NextResponse.json({ success: true, transfer: rpcData }, { status: 201 });
    }

    if (rpcError) {
      const knownError = parseTransferError(rpcError);
      if (knownError) {
        return NextResponse.json({ error: knownError.error }, { status: knownError.status });
      }
      // If error is not a missing-function or legacy profile_id constraint error, return database error
      const shouldFallback =
        ["PGRST202", "42883", "23502"].includes(rpcError.code || "") ||
        /execute_interbank_transfer|profile_id/i.test(`${rpcError.message || ""} ${rpcError.details || ""}`);

      if (!shouldFallback) {
        console.error("Interbank transfer RPC error:", rpcError);
        return NextResponse.json({ error: rpcError.message || "Transfer could not be processed." }, { status: 400 });
      }
    }

    // Fallback: Perform transfer directly via Supabase client if SQL function is not yet installed
    const { data: senderProfile } = await supabase
      .from("users")
      .select("id, full_name, account_id, status")
      .eq("id", user.id)
      .single();

    if (!senderProfile || senderProfile.status !== "active") {
      return NextResponse.json({ error: "An active account is required to transfer funds." }, { status: 403 });
    }

    const reference = generateTransferReference();
    const nowIso = new Date().toISOString();
    const noteSuffix = body.note ? ` — ${body.note}` : "";
    const feeSuffix = calculatedFee > 0 ? ` [Fee: $${calculatedFee.toFixed(2)}]` : "";

    // 1. Debit sender (total debit = amount + fee)
    const recipientDisplayName = recipientUser?.full_name || body.accountName;
    const recipientAccountDisplay = recipientUser?.account_id || body.accountNumber;

    const { data: senderTxn, error: senderTxnError } = await insertTransaction(supabase, {
      user_id: user.id,
      profile_id: user.id,
      type: "transfer",
      status: "completed",
      amount: totalDebit,
      method_key: "interbank",
      method_label: "Interbank Transfer",
      description: `Interbank transfer to ${recipientDisplayName} (${body.bankName} · ${recipientAccountDisplay})${feeSuffix}${noteSuffix}`,
      reference,
      completed_at: nowIso,
      created_at: nowIso
    });

    if (senderTxnError) {
      console.error("Sender debit error:", senderTxnError);
      return NextResponse.json({ error: describeDbError(senderTxnError) }, { status: 400 });
    }

    let recipientTxnId: string | null = null;

    // 2. If recipient is a PayBridge user, credit recipient (recipient receives sent amount)
    if (recipientUser) {
      const { data: recipientTxn, error: recipientTxnError } = await insertTransaction(supabase, {
        user_id: recipientUser.id,
        profile_id: recipientUser.id,
        type: "deposit",
        status: "completed",
        amount: body.amount,
        method_key: "interbank",
        method_label: "Interbank Transfer",
        description: `Interbank transfer from ${senderProfile.full_name} (${body.bankName} · ${senderProfile.account_id})${noteSuffix}`,
        reference,
        completed_at: nowIso,
        created_at: nowIso
      });

      if (recipientTxnError) {
        console.error("Recipient credit error:", recipientTxnError);
      } else if (recipientTxn) {
        recipientTxnId = (recipientTxn as { id?: string }).id || null;
      }
    }

    // 3. Record in interbank_transfers table if table exists
    const senderTxnId = (senderTxn as { id?: string })?.id;
    if (senderTxnId) {
      try {
        await supabase.from("interbank_transfers").insert({
          sender_id: user.id,
          recipient_id: recipientUser ? recipientUser.id : null,
          sender_transaction_id: senderTxnId,
          recipient_transaction_id: recipientTxnId,
          bank_name: body.bankName,
          routing_number: body.routingNumber || null,
          account_number: body.accountNumber,
          account_name: recipientDisplayName,
          amount: body.amount,
          fee: calculatedFee,
          transfer_type: body.transferType,
          reference,
          note: body.note || null,
          status: "completed"
        });
      } catch {
        // Table may not exist yet if migration has not been applied
      }
    }

    return NextResponse.json(
      {
        success: true,
        transfer: {
          id: senderTxnId,
          reference,
          sender_id: user.id,
          recipient_id: recipientUser?.id || null,
          is_internal: Boolean(recipientUser),
          recipient_name: recipientDisplayName,
          recipient_account: recipientAccountDisplay,
          bank_name: body.bankName,
          amount: body.amount,
          fee: calculatedFee,
          total_debited: totalDebit,
          transfer_type: body.transferType,
          delivery_speed: isInternal ? "Immediate" : "1 month",
          status: "completed",
          available_balance: currentBalance - totalDebit,
          created_at: nowIso
        }
      },
      { status: 201 }
    );
  } catch (error) {
    console.error("Interbank transfer crashed:", error);
    return NextResponse.json({ error: "Could not process transfer. Please try again." }, { status: 500 });
  }
}

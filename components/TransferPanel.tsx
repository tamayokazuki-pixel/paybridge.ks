"use client";

import { useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowRightLeft,
  Building2,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  Search,
  ShieldCheck,
  UserCheck,
  Zap
} from "lucide-react";
import { money } from "@/lib/format";
import {
  SUPPORTED_BANKS,
  TRANSFER_SPEEDS,
  getTransferFee,
  isValidAccountNumber,
  maskAccountNumber,
  type InterbankTransfer,
  type RecipientProfile
} from "@/lib/transfers";

type TransferPanelProps = {
  availableBalance: number;
  accountActive: boolean;
  currentUserAccountId: string;
  initialTransfers?: InterbankTransfer[];
  onTransferSuccess?: () => void;
  onViewTransactions?: () => void;
};

export function TransferPanel({
  availableBalance,
  accountActive,
  currentUserAccountId,
  initialTransfers = [],
  onTransferSuccess,
  onViewTransactions
}: TransferPanelProps) {
  // Modes: "internal" (PayBridge user) vs "external" (Commercial bank)
  const [mode, setMode] = useState<"internal" | "external">("internal");

  // Internal transfer fields
  const [internalQuery, setInternalQuery] = useState("");
  const [isSearchingRecipient, setIsSearchingRecipient] = useState(false);
  const [recipient, setRecipient] = useState<RecipientProfile | null>(null);
  const [lookupError, setLookupError] = useState("");

  // External transfer fields
  const [selectedBankId, setSelectedBankId] = useState(SUPPORTED_BANKS[1].id);
  const [customBankName, setCustomBankName] = useState("");
  const [routingNumber, setRoutingNumber] = useState(SUPPORTED_BANKS[1].routingNumber);
  const [accountNumber, setAccountNumber] = useState("");
  const [confirmAccountNumber, setConfirmAccountNumber] = useState("");
  const [accountName, setAccountName] = useState("");
  const [transferType, setTransferType] = useState<"instant" | "standard" | "wire" | "ach">("instant");

  // Common transfer fields
  const [amount, setAmount] = useState("100");
  const [note, setNote] = useState("");

  // Workflow state: "form" | "review" | "success"
  const [step, setStep] = useState<"form" | "review" | "success">("form");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [successReceipt, setSuccessReceipt] = useState<{
    reference: string;
    amount: number;
    fee: number;
    totalDebited: number;
    recipientName: string;
    recipientAccount: string;
    bankName: string;
    date: string;
  } | null>(null);

  // Transfers history
  const [transfers, setTransfers] = useState<InterbankTransfer[]>(initialTransfers);
  const [copiedRef, setCopiedRef] = useState(false);

  const parsedAmount = Number(amount) || 0;
  const currentFee = useMemo(() => {
    return getTransferFee(transferType, mode === "internal");
  }, [transferType, mode]);

  const totalDebit = parsedAmount + currentFee;
  const isOverBalance = totalDebit > availableBalance;

  // Selected bank name resolution
  const resolvedBankName = useMemo(() => {
    if (mode === "internal") return "PayBridge Bank";
    if (selectedBankId === "other") return customBankName.trim() || "Commercial Bank";
    const found = SUPPORTED_BANKS.find((b) => b.id === selectedBankId);
    return found ? found.name : "Commercial Bank";
  }, [mode, selectedBankId, customBankName]);

  function handleBankSelect(bankId: string) {
    setSelectedBankId(bankId);
    const bank = SUPPORTED_BANKS.find((b) => b.id === bankId);
    if (bank && bank.routingNumber) {
      setRoutingNumber(bank.routingNumber);
    } else if (bankId === "other") {
      setRoutingNumber("");
    }
  }

  async function handleLookupRecipient() {
    const q = internalQuery.trim();
    if (!q) {
      setLookupError("Please enter an Account ID, username, or email.");
      return;
    }
    setLookupError("");
    setIsSearchingRecipient(true);
    try {
      const res = await fetch(`/api/transfers/lookup?query=${encodeURIComponent(q)}`);
      const data = await res.json();
      if (!res.ok || !data.found) {
        setRecipient(null);
        setLookupError(data.message || data.error || "No recipient found.");
      } else {
        setRecipient(data);
      }
    } catch {
      setLookupError("Failed to lookup recipient.");
    } finally {
      setIsSearchingRecipient(false);
    }
  }

  function handleQuickAmount(pct: number) {
    if (pct === 1) {
      const maxPossible = Math.max(0, Math.floor((availableBalance - currentFee) * 100) / 100);
      setAmount(maxPossible.toFixed(2));
    } else {
      const calculated = Math.max(1, Math.floor(availableBalance * pct * 100) / 100);
      setAmount(calculated.toFixed(2));
    }
  }

  function validateBeforeReview(): boolean {
    setErrorMessage("");
    if (!accountActive) {
      setErrorMessage("Your account is suspended. Transfers are unavailable.");
      return false;
    }
    if (parsedAmount < 1.0) {
      setErrorMessage("Minimum transfer amount is $1.00.");
      return false;
    }
    if (isOverBalance) {
      setErrorMessage(`Transfer amount plus fee (${money(totalDebit)}) exceeds your available balance (${money(availableBalance)}).`);
      return false;
    }

    if (mode === "internal") {
      if (!recipient) {
        setErrorMessage("Please look up and select a verified PayBridge recipient first.");
        return false;
      }
    } else {
      if (!resolvedBankName || resolvedBankName === "Commercial Bank") {
        setErrorMessage("Please select or enter the recipient's bank name.");
        return false;
      }
      if (!accountName.trim()) {
        setErrorMessage("Please enter the recipient's account holder name.");
        return false;
      }
      if (!isValidAccountNumber(accountNumber)) {
        setErrorMessage("Please enter a valid account number (at least 4 digits).");
        return false;
      }
      if (accountNumber !== confirmAccountNumber) {
        setErrorMessage("Account numbers do not match.");
        return false;
      }
    }
    return true;
  }

  function proceedToReview(e: React.FormEvent) {
    e.preventDefault();
    if (validateBeforeReview()) {
      setStep("review");
    }
  }

  async function executeTransfer() {
    setErrorMessage("");
    setIsSubmitting(true);

    const payload = {
      recipientIdentifier: mode === "internal" ? recipient?.account_id : undefined,
      bankName: resolvedBankName,
      accountNumber: mode === "internal" ? recipient?.account_id : accountNumber.trim(),
      routingNumber: mode === "internal" ? "021000021" : routingNumber.trim(),
      accountName: mode === "internal" ? recipient?.full_name : accountName.trim(),
      amount: parsedAmount,
      fee: currentFee,
      transferType,
      note: note.trim()
    };

    try {
      const res = await fetch("/api/transfers/interbank", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const data = await res.json();

      if (!res.ok || !data.success) {
        setErrorMessage(data.error || "Transfer failed. Please check your details.");
        setStep("form");
        return;
      }

      setSuccessReceipt({
        reference: data.transfer.reference,
        amount: parsedAmount,
        fee: Number(data.transfer.fee ?? currentFee),
        totalDebited: Number(data.transfer.total_debited ?? totalDebit),
        recipientName: mode === "internal" ? recipient?.full_name || "PayBridge User" : accountName.trim(),
        recipientAccount: mode === "internal" ? recipient?.account_id || "" : accountNumber.trim(),
        bankName: resolvedBankName,
        date: new Date().toLocaleString()
      });

      // Update local history
      setTransfers((prev) => [data.transfer, ...prev]);
      setStep("success");
      if (onTransferSuccess) onTransferSuccess();
    } catch {
      setErrorMessage("Network error occurred while processing transfer.");
      setStep("form");
    } finally {
      setIsSubmitting(false);
    }
  }

  function resetTransferForm() {
    setStep("form");
    setAmount("100");
    setNote("");
    setRecipient(null);
    setInternalQuery("");
    setAccountNumber("");
    setConfirmAccountNumber("");
    setAccountName("");
    setSuccessReceipt(null);
    setErrorMessage("");
    setLookupError("");
  }

  async function copyToClipboard(text: string) {
    await navigator.clipboard.writeText(text);
    setCopiedRef(true);
    setTimeout(() => setCopiedRef(false), 2500);
  }

  return (
    <div className="space-y-6">
      {/* Header and Balance Card */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl bg-gradient-to-br from-navy to-navy2 p-6 text-white shadow-lg">
        <div>
          <div className="flex items-center gap-2 text-teal">
            <ArrowRightLeft size={22} />
            <span className="text-xs font-bold uppercase tracking-wider">Secure Transfer</span>
          </div>
          <h2 className="mt-1 font-head text-2xl font-bold">Interbank Transfer</h2>
          <p className="mt-1 text-xs text-white/60">
            Transfer funds securely to any PayBridge member or external commercial bank account.
          </p>
        </div>
        <div className="rounded-xl border border-white/10 bg-white/5 p-4 text-right">
          <p className="text-xs uppercase tracking-wider text-white/40">Available to Send</p>
          <p className="mt-1 font-head text-3xl font-black text-teal">{money(availableBalance)}</p>
          <p className="mt-1 text-xs text-white/50">Your Account: {currentUserAccountId}</p>
        </div>
      </div>

      {errorMessage && (
        <div className="flex items-center gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm font-semibold text-red-700">
          <AlertCircle size={20} className="shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* Main Transfer Flow Card */}
      <div className="card overflow-hidden">
        {step === "form" && (
          <form onSubmit={proceedToReview} className="p-6 md:p-8">
            {/* Mode Switcher */}
            <div className="mb-6 grid grid-cols-2 gap-3 rounded-xl bg-off p-1.5">
              <button
                type="button"
                onClick={() => {
                  setMode("internal");
                  setErrorMessage("");
                }}
                className={`flex items-center justify-center gap-2 rounded-lg py-3 text-sm font-bold transition-all ${
                  mode === "internal"
                    ? "bg-white text-navy shadow-sm"
                    : "text-grey hover:text-navy"
                }`}
              >
                <Zap size={16} className={mode === "internal" ? "text-teal" : ""} />
                PayBridge User (Instant)
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode("external");
                  setErrorMessage("");
                }}
                className={`flex items-center justify-center gap-2 rounded-lg py-3 text-sm font-bold transition-all ${
                  mode === "external"
                    ? "bg-white text-navy shadow-sm"
                    : "text-grey hover:text-navy"
                }`}
              >
                <Building2 size={16} className={mode === "external" ? "text-teal" : ""} />
                Other Commercial Bank
              </button>
            </div>

            {/* Mode 1: Internal PayBridge Transfer */}
            {mode === "internal" ? (
              <div className="space-y-4">
                <div>
                  <label className="label">Recipient PayBridge Account</label>
                  <p className="mb-2 text-xs text-grey">
                    Enter the recipient&apos;s Account ID (e.g. PB...), username, or registered email.
                  </p>
                  <div className="flex gap-2">
                    <div className="relative flex-1">
                      <Search size={18} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-grey" />
                      <input
                        type="text"
                        className="input pl-10"
                        placeholder="e.g. PB18AC90, alex_dev, or alex@example.com"
                        value={internalQuery}
                        onChange={(e) => {
                          setInternalQuery(e.target.value);
                          if (recipient) setRecipient(null);
                        }}
                      />
                    </div>
                    <button
                      type="button"
                      onClick={handleLookupRecipient}
                      disabled={isSearchingRecipient || !internalQuery.trim()}
                      className="btn-secondary px-5"
                    >
                      {isSearchingRecipient ? "Searching..." : "Lookup"}
                    </button>
                  </div>
                  {lookupError && (
                    <p className="mt-2 text-xs font-semibold text-red-600">{lookupError}</p>
                  )}
                </div>

                {recipient && (
                  <div className="flex items-center justify-between rounded-xl border border-teal/30 bg-teal/5 p-4">
                    <div className="flex items-center gap-3">
                      <div className="grid h-10 w-10 place-items-center rounded-full bg-teal text-navy font-bold">
                        <UserCheck size={20} />
                      </div>
                      <div>
                        <div className="flex items-center gap-2">
                          <p className="font-bold text-navy">{recipient.full_name}</p>
                          <span className="flex items-center gap-1 rounded-full bg-teal/20 px-2 py-0.5 text-[11px] font-bold text-teal2">
                            <ShieldCheck size={12} /> Verified
                          </span>
                        </div>
                        <p className="text-xs text-grey">
                          Account: {recipient.account_id} · {recipient.account_type || "Checking"}
                        </p>
                      </div>
                    </div>
                    <div className="text-right">
                      <span className="rounded-lg bg-navy/5 px-2.5 py-1 text-xs font-semibold text-navy">
                        PayBridge Bank
                      </span>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              /* Mode 2: External Commercial Bank Transfer */
              <div className="space-y-4">
                <div className="grid gap-4 md:grid-cols-2">
                  <div>
                    <label className="label">Destination Bank</label>
                    <select
                      className="select"
                      value={selectedBankId}
                      onChange={(e) => handleBankSelect(e.target.value)}
                    >
                      {SUPPORTED_BANKS.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  {selectedBankId === "other" ? (
                    <div>
                      <label className="label">Bank Name</label>
                      <input
                        type="text"
                        className="input"
                        placeholder="Enter full bank or institution name"
                        value={customBankName}
                        onChange={(e) => setCustomBankName(e.target.value)}
                        required
                      />
                    </div>
                  ) : (
                    <div>
                      <label className="label">Routing Number (ABA)</label>
                      <input
                        type="text"
                        className="input font-mono"
                        placeholder="9-digit routing number"
                        value={routingNumber}
                        onChange={(e) => setRoutingNumber(e.target.value)}
                      />
                    </div>
                  )}
                </div>

                <div className="grid gap-4 md:grid-cols-2">
                  <div>
                    <label className="label">Recipient Account Number</label>
                    <input
                      type="text"
                      className="input font-mono"
                      placeholder="Enter account number"
                      value={accountNumber}
                      onChange={(e) => setAccountNumber(e.target.value)}
                      required
                    />
                  </div>
                  <div>
                    <label className="label">Confirm Account Number</label>
                    <input
                      type="text"
                      className="input font-mono"
                      placeholder="Re-enter account number"
                      value={confirmAccountNumber}
                      onChange={(e) => setConfirmAccountNumber(e.target.value)}
                      required
                    />
                  </div>
                </div>

                <div className="grid gap-4 md:grid-cols-2">
                  <div>
                    <label className="label">Recipient Full Name</label>
                    <input
                      type="text"
                      className="input"
                      placeholder="Account holder's legal name"
                      value={accountName}
                      onChange={(e) => setAccountName(e.target.value)}
                      required
                    />
                  </div>
                  <div>
                    <label className="label">Transfer Speed / Network</label>
                    <select
                      className="select"
                      value={transferType}
                      onChange={(e) =>
                        setTransferType(e.target.value as "instant" | "standard" | "wire" | "ach")
                      }
                    >
                      <option value="instant">{TRANSFER_SPEEDS.instant.displayText}</option>
                      <option value="ach">{TRANSFER_SPEEDS.ach.displayText}</option>
                      <option value="wire">{TRANSFER_SPEEDS.wire.displayText}</option>
                    </select>
                    <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1 text-xs text-grey">
                      <span>
                        Transfer speed fee:{" "}
                        {currentFee > 0 ? (
                          <strong className="text-navy">{money(currentFee)}</strong>
                        ) : (
                          <strong className="text-teal2">Free ($0.00)</strong>
                        )}
                      </span>
                      <span>
                        Delivery speed: <strong className="text-navy">1 month</strong>
                      </span>
                    </div>
                    <p className="mt-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1 text-[11px] font-medium text-amber-800">
                      Transfers to other banks take 1 month to deliver regardless of transfer speed fee.
                    </p>
                  </div>
                </div>
              </div>
            )}

            {/* Transfer Amount and Presets */}
            <div className="mt-6 border-t border-slate-100 pt-6">
              <div className="flex items-center justify-between">
                <label className="label">Amount to Send</label>
                <div className="flex items-center gap-2">
                  <span className="text-xs text-grey">Quick select:</span>
                  {[0.25, 0.5, 1].map((pct) => (
                    <button
                      key={pct}
                      type="button"
                      onClick={() => handleQuickAmount(pct)}
                      className="rounded bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-700 hover:bg-slate-200"
                    >
                      {pct === 1 ? "Max" : `${pct * 100}%`}
                    </button>
                  ))}
                </div>
              </div>

              <div className="relative mt-2">
                <span className="absolute left-4 top-1/2 -translate-y-1/2 font-head text-2xl font-bold text-grey">
                  $
                </span>
                <input
                  type="number"
                  step="0.01"
                  min="1"
                  className={`input pl-9 font-head text-3xl font-black ${
                    isOverBalance ? "border-red-500 bg-red-50 text-red-700" : ""
                  }`}
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  required
                />
              </div>

              {parsedAmount > 0 && currentFee > 0 && (
                <div className="mt-2 flex items-center justify-between rounded-lg bg-off px-3 py-2 text-xs">
                  <span className="text-grey">
                    Transfer: <strong>{money(parsedAmount)}</strong> + Speed fee: <strong>{money(currentFee)}</strong>
                  </span>
                  <span className="font-bold text-navy">
                    Total debit: {money(totalDebit)}
                  </span>
                </div>
              )}

              {isOverBalance && (
                <p className="mt-2 text-xs font-semibold text-red-600">
                  Total amount plus fee ({money(totalDebit)}) exceeds your available balance ({money(availableBalance)}).
                </p>
              )}
            </div>

            {/* Note / Narration */}
            <div className="mt-4">
              <label className="label">Note or Purpose of Payment (Optional)</label>
              <input
                type="text"
                className="input"
                placeholder="e.g. Invoice #204, Apartment rent, Freelance payment"
                value={note}
                maxLength={100}
                onChange={(e) => setNote(e.target.value)}
              />
            </div>

            {/* Action Buttons */}
            <div className="mt-8 flex justify-end gap-3">
              <button
                type="submit"
                disabled={!accountActive || isOverBalance || parsedAmount < 1}
                className="btn-primary w-full py-3.5 text-base md:w-auto md:px-8 disabled:opacity-50"
              >
                Review Transfer Details
              </button>
            </div>
          </form>
        )}

        {/* Step 2: Review and Authorize Modal */}
        {step === "review" && (
          <div className="p-6 md:p-8">
            <div className="mb-6 flex items-center gap-3 border-b border-slate-100 pb-4">
              <div className="grid h-10 w-10 place-items-center rounded-full bg-teal/20 text-teal2">
                <ShieldCheck size={24} />
              </div>
              <div>
                <h3 className="font-head text-xl font-bold">Review Transfer</h3>
                <p className="text-xs text-grey">Verify all payment details before authorizing.</p>
              </div>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-6 space-y-4">
              <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                <span className="text-sm text-grey">Transfer Amount</span>
                <span className="font-head text-2xl font-black text-navy">{money(parsedAmount)}</span>
              </div>

              <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                <span className="text-sm text-grey">
                  Transfer Speed Fee ({mode === "internal" ? "PayBridge Instant" : transferType === "ach" ? "Standard ACH" : transferType === "wire" ? "Domestic Wire" : "Instant Interbank"})
                </span>
                <span className={`font-bold ${currentFee > 0 ? "text-navy" : "text-teal2"}`}>
                  {currentFee > 0 ? money(currentFee) : "$0.00 (Free)"}
                </span>
              </div>

              <div className="flex items-center justify-between rounded-xl bg-white p-3.5 border border-slate-200 shadow-sm">
                <span className="text-sm font-bold text-navy">Total Debited from Account</span>
                <span className="font-head text-xl font-black text-navy">{money(totalDebit)}</span>
              </div>

              <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                <span className="text-sm text-grey">Recipient</span>
                <span className="font-bold text-navy">
                  {mode === "internal" ? recipient?.full_name : accountName}
                </span>
              </div>

              <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                <span className="text-sm text-grey">Destination Bank</span>
                <span className="font-bold text-navy">{resolvedBankName}</span>
              </div>

              <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                <span className="text-sm text-grey">Account Number</span>
                <span className="font-mono font-bold text-navy">
                  {maskAccountNumber(mode === "internal" ? recipient?.account_id || "" : accountNumber)}
                </span>
              </div>

              <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                <span className="text-sm text-grey">Delivery Timeline</span>
                <span className="font-semibold text-navy">
                  {mode === "internal" ? "Immediate (Instant)" : "1 month"}
                </span>
              </div>

              {mode === "external" && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-800">
                  <span className="font-bold">Estimated Delivery:</span> Transfers to other commercial banks take 1 month to arrive regardless of transfer speed fee.
                </div>
              )}

              {note && (
                <div className="flex items-center justify-between">
                  <span className="text-sm text-grey">Payment Note</span>
                  <span className="text-sm font-medium text-slate-700">{note}</span>
                </div>
              )}
            </div>

            <div className="mt-8 flex flex-col-reverse gap-3 md:flex-row md:justify-end">
              <button
                type="button"
                onClick={() => setStep("form")}
                disabled={isSubmitting}
                className="btn-secondary w-full md:w-auto"
              >
                Back to Edit
              </button>
              <button
                type="button"
                onClick={executeTransfer}
                disabled={isSubmitting}
                className="btn-primary w-full md:w-auto md:px-8 disabled:opacity-50"
              >
                {isSubmitting ? "Processing Transfer..." : "Confirm & Send Funds"}
              </button>
            </div>
          </div>
        )}

        {/* Step 3: Success Screen */}
        {step === "success" && successReceipt && (
          <div className="p-8 text-center">
            <div className="mx-auto mb-4 grid h-16 w-16 place-items-center rounded-full bg-teal/20 text-teal2">
              <CheckCircle2 size={36} />
            </div>
            <h3 className="font-head text-2xl font-bold text-navy">Transfer Sent Successfully!</h3>
            <p className="mt-1 text-sm text-grey">
              {mode === "internal"
                ? "The funds have been transferred instantly and recorded in your transaction history."
                : "The transfer to the external bank has been initiated and will take 1 month to arrive."}
            </p>

            <div className="mx-auto mt-6 max-w-md rounded-2xl border border-slate-200 bg-slate-50 p-6 text-left space-y-3">
              <div className="flex justify-between border-b border-slate-200 pb-2">
                <span className="text-xs text-grey">Reference</span>
                <div className="flex items-center gap-1.5 font-mono text-xs font-bold text-navy">
                  <span>{successReceipt.reference}</span>
                  <button
                    type="button"
                    onClick={() => copyToClipboard(successReceipt.reference)}
                    className="text-grey hover:text-navy"
                    title="Copy reference"
                  >
                    <Copy size={13} />
                  </button>
                  {copiedRef && <span className="text-[10px] text-teal2">Copied</span>}
                </div>
              </div>

              <div className="flex justify-between border-b border-slate-200 pb-2">
                <span className="text-xs text-grey">Amount Sent</span>
                <span className="font-bold text-navy">{money(successReceipt.amount)}</span>
              </div>

              <div className="flex justify-between border-b border-slate-200 pb-2">
                <span className="text-xs text-grey">Transfer Speed Fee</span>
                <span className={`font-semibold ${successReceipt.fee > 0 ? "text-navy" : "text-teal2"}`}>
                  {successReceipt.fee > 0 ? money(successReceipt.fee) : "$0.00 (Free)"}
                </span>
              </div>

              <div className="flex justify-between border-b border-slate-200 pb-2">
                <span className="text-xs text-grey font-bold">Total Debited</span>
                <span className="font-bold text-navy">{money(successReceipt.totalDebited)}</span>
              </div>

              <div className="flex justify-between border-b border-slate-200 pb-2">
                <span className="text-xs text-grey">Recipient</span>
                <span className="font-semibold text-navy">{successReceipt.recipientName}</span>
              </div>

              <div className="flex justify-between border-b border-slate-200 pb-2">
                <span className="text-xs text-grey">Bank</span>
                <span className="font-semibold text-navy">{successReceipt.bankName}</span>
              </div>

              <div className="flex justify-between border-b border-slate-200 pb-2">
                <span className="text-xs text-grey">Delivery Timeline</span>
                <span className="font-semibold text-navy">
                  {mode === "internal" ? "Immediate (Instant)" : "1 month"}
                </span>
              </div>

              <div className="flex justify-between">
                <span className="text-xs text-grey">Timestamp</span>
                <span className="text-xs text-slate-600">{successReceipt.date}</span>
              </div>
            </div>

            <div className="mt-8 flex justify-center gap-3">
              <button
                type="button"
                onClick={resetTransferForm}
                className="btn-primary"
              >
                Send Another Transfer
              </button>
              {onViewTransactions && (
                <button
                  type="button"
                  onClick={onViewTransactions}
                  className="btn-secondary"
                >
                  View Transactions
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Transfers History Card */}
      {transfers.length > 0 && (
        <div className="card overflow-hidden">
          <div className="flex items-center justify-between border-b border-slate-100 p-5">
            <div className="flex items-center gap-2">
              <Clock size={18} className="text-teal" />
              <h3 className="font-head text-lg font-bold">Recent Interbank Transfers</h3>
            </div>
            {onViewTransactions && (
              <button
                type="button"
                onClick={onViewTransactions}
                className="flex items-center gap-1 text-xs font-bold text-teal2 hover:underline"
              >
                All Transactions <ExternalLink size={12} />
              </button>
            )}
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Recipient / Bank</th>
                  <th>Reference</th>
                  <th>Amount</th>
                  <th>Status</th>
                  <th>Date</th>
                </tr>
              </thead>
              <tbody>
                {transfers.slice(0, 8).map((tx) => (
                  <tr key={tx.id || tx.reference}>
                    <td>
                      <div>
                        <p className="font-bold text-navy">{tx.account_name}</p>
                        <p className="text-xs text-grey">
                          {tx.bank_name} · {maskAccountNumber(tx.account_number)}
                        </p>
                      </div>
                    </td>
                    <td className="font-mono text-xs">{tx.reference}</td>
                    <td className="font-semibold text-red-700">
                      −{money(Number(tx.amount))}
                    </td>
                    <td>
                      <span className="pill completed">completed</span>
                    </td>
                    <td className="text-xs text-grey">
                      {new Date(tx.created_at).toLocaleDateString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

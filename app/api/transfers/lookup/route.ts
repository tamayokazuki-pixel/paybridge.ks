import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase-server";

export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { searchParams } = new URL(request.url);
  const query = (searchParams.get("query") || "").trim();

  if (!query) {
    return NextResponse.json({ error: "Search query is required." }, { status: 400 });
  }

  try {
    const supabase = createSupabaseAdminClient();

    // Look up by account_id, username, or email
    const { data: recipient, error } = await supabase
      .from("users")
      .select("id, account_id, full_name, username, status, account_type")
      .or(`account_id.ilike.${query},username.ilike.${query},email.ilike.${query}`)
      .limit(1)
      .maybeSingle();

    if (error) {
      console.error("Recipient lookup error:", error);
      return NextResponse.json({ error: "Lookup failed. Please try again." }, { status: 500 });
    }

    if (!recipient) {
      return NextResponse.json({
        found: false,
        message: "No PayBridge user found with that account ID or username."
      });
    }

    if (recipient.id === user.id) {
      return NextResponse.json({
        found: false,
        is_self: true,
        message: "You cannot transfer funds to your own account."
      });
    }

    if (recipient.status === "suspended") {
      return NextResponse.json({
        found: false,
        is_suspended: true,
        message: "This account is currently unable to receive transfers."
      });
    }

    return NextResponse.json({
      found: true,
      is_internal: true,
      account_id: recipient.account_id,
      full_name: recipient.full_name,
      username: recipient.username,
      account_type: recipient.account_type || "Personal Checking",
      bank_name: "PayBridge Bank"
    });
  } catch (err) {
    console.error("Recipient lookup crashed:", err);
    return NextResponse.json({ error: "Lookup failed." }, { status: 500 });
  }
}

import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase-server";

export async function GET() {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    const supabase = createSupabaseAdminClient();
    const { data: transfers, error } = await supabase
      .from("interbank_transfers")
      .select("*")
      .or(`sender_id.eq.${user.id},recipient_id.eq.${user.id}`)
      .order("created_at", { ascending: false })
      .limit(50);

    if (error) {
      // Table may not exist yet if migration hasn't been run; return empty list
      return NextResponse.json({ transfers: [] });
    }

    return NextResponse.json({ transfers: transfers || [] });
  } catch (err) {
    console.error("Transfers history error:", err);
    return NextResponse.json({ transfers: [] });
  }
}

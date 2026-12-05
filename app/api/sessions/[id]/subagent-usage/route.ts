import { jsonError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { getSubagentUsage } from "@/lib/subagent-usage";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    return NextResponse.json(await getSubagentUsage(id));
  } catch (error) {
    return jsonError(String(error), 500);
  }
}

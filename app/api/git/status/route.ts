import { errorMessage } from "@/lib/errors";
import { jsonError } from "@/lib/api-route";
import { NextRequest, NextResponse } from "next/server";
import { requireAllowedDirectory } from "@/lib/file-access";
import { getGitStatus } from "@/lib/git-changes";

export async function GET(request: NextRequest) {
  try {
    const cwd = request.nextUrl.searchParams.get("cwd") ?? "";

    const directory = await requireAllowedDirectory(cwd);
    if (directory instanceof Response) return directory;

    return NextResponse.json(await getGitStatus(cwd, request.signal, { lines: request.nextUrl.searchParams.get("lines") !== "0" }));
  } catch (error) {
    if (request.signal.aborted) return new NextResponse(null, { status: 499 });
    return jsonError(errorMessage(error), 500);
  }
}

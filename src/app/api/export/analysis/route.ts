import { NextResponse } from "next/server";
import { getCurrentUser } from "@/features/auth/auth";
import { exportAnalysisXlsx } from "@/features/mandates/services/export/analysis-export";
import { getISOTimestamp } from "@/lib/utils";
import { downloadResponse } from "@/lib/deployment/download";

const XLSX_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export async function GET() {
  const user = await getCurrentUser();
  if (!user?.isReviewer) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  try {
    const buffer = await exportAnalysisXlsx();
    const timestamp = getISOTimestamp();
    // Awaited, so a failed staging mark reaches this route's catch.
    return await downloadResponse(buffer, {
      contentType: XLSX_CONTENT_TYPE,
      fileName: `${timestamp}_mandate_analysis_data.xlsx`,
      format: "xlsx",
    });
  } catch (error) {
    console.error("Analysis export error:", error);
    return NextResponse.json({ error: "Failed to export" }, { status: 500 });
  }
}

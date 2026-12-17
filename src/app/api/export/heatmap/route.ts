import { NextResponse } from "next/server";
import { getCurrentUser } from "@/features/auth/auth";
import { exportHeatmapXlsx } from "@/features/mandates/services/export/heatmap-export";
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
    const buffer = await exportHeatmapXlsx();
    const timestamp = getISOTimestamp();
    // Awaited, so a failed staging mark reaches this route's catch.
    return await downloadResponse(buffer, {
      contentType: XLSX_CONTENT_TYPE,
      fileName: `${timestamp}_cocitation_2026_vs_2027.xlsx`,
      format: "xlsx",
    });
  } catch (error) {
    console.error("Heatmap export error:", error);
    return NextResponse.json({ error: "Failed to export" }, { status: 500 });
  }
}

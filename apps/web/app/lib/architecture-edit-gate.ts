import { NextResponse } from "next/server";
import { ARCHITECTURE_EDIT_ENABLED } from "./architecture-edit";

/** The response to return while the feature is off, or null to proceed. */
export function architectureEditGate(): NextResponse | null {
  if (ARCHITECTURE_EDIT_ENABLED) return null;
  return NextResponse.json(
    { success: false, error: "Architecture editing is not available." },
    { status: 404 },
  );
}

import { NextResponse } from "next/server";
import { checkDatabaseReadiness } from "../../../server/databaseReadiness";
import {
  getDatabasePool,
  hasDatabaseConfiguration,
} from "../../../server/database/pool";

export const dynamic = "force-dynamic";

export async function GET() {
  const configured = hasDatabaseConfiguration();
  const readiness = await checkDatabaseReadiness({
    configured,
    pool: configured ? getDatabasePool() : undefined,
    production: process.env.NODE_ENV === "production",
  });

  return NextResponse.json(
    { service: "nexus", ...readiness },
    { status: readiness.ready ? 200 : 503 },
  );
}

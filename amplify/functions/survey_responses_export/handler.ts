import { iterateSessions, type SessionQueryParams } from "../shared/survey_sessions";
import { resolveTenantContext } from "../shared/tenant_auth";
import { CSV_HEADER, sessionToCsvRows, sessionToParticipationRecord, type ExportSession } from "./csv";
import { createSummary, openSlices, summarizeSlices, type SummarySlice } from "../shared/session_summary";

type AnyApiGwEvent = any;
type AnyLambdaContext = { getRemainingTimeInMillis: () => number };
type AnyResult = { statusCode: number; headers: Record<string, string>; body: string };

const SURVEY_RESPONSES_TABLE_NAME = process.env.SURVEY_RESPONSES_TABLE_NAME ?? "";

// Lambda-Antworten hinter API Gateway sind auf 6 MB begrenzt, daher Teilabrufe mit Größenbudget.
const CHUNK_BYTES = Number(process.env.EXPORT_CHUNK_BYTES ?? 4 * 1024 * 1024);
// Die HTTP API bricht nach 30 s ab: nach Ablauf des Zeitbudgets wird das Teilstück abgeschlossen.
const MIN_REMAINING_MS = 9000;

const EXPOSED_HEADERS = "x-next-cursor,x-sessions,x-rows,content-disposition";

const baseHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Allow-Methods": "OPTIONS,GET",
  "Access-Control-Expose-Headers": EXPOSED_HEADERS,
};

function jsonResponse(statusCode: number, body: unknown): AnyResult {
  return {
    statusCode,
    headers: { "Content-Type": "application/json", ...baseHeaders },
    body: typeof body === "string" ? body : JSON.stringify(body),
  };
}

/** `answers`: CSV mit einer Zeile pro Antwort (ereignisbasiert), `sessions`: JSON mit einem Datensatz pro Sitzung (teilnahmebasiert). */
type ExportLayout = "answers" | "sessions";

type ParseResult = { params: SessionQueryParams; layout: ExportLayout; includeEmpty: boolean } | { error: AnyResult };

function toIso(raw: unknown): string | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function parseParams(event: AnyApiGwEvent, tenantId: string): ParseResult {
  const query = event?.queryStringParameters ?? {};

  const surveyId = String(query.surveyId ?? "").trim();
  if (!surveyId) {
    return { error: jsonResponse(400, { message: "surveyId query parameter is required" }) };
  }

  const fromIso = toIso(query.from);
  const toIsoValue = toIso(query.to);
  if (!fromIso || !toIsoValue) {
    return { error: jsonResponse(400, { message: "from and to must be valid ISO dates" }) };
  }
  if (fromIso > toIsoValue) {
    return { error: jsonResponse(400, { message: "from must not be after to" }) };
  }

  let version: number | undefined;
  if (query.version !== undefined && String(query.version).trim() !== "") {
    version = Number(query.version);
    if (!Number.isInteger(version)) {
      return { error: jsonResponse(400, { message: "version must be an integer" }) };
    }
  }

  const rawLayout = String(query.layout ?? "").trim() || "answers";
  if (rawLayout !== "answers" && rawLayout !== "sessions") {
    return { error: jsonResponse(400, { message: "layout must be answers or sessions" }) };
  }
  const layout: ExportLayout = rawLayout;
  // Sitzungen ohne Antworten (z. B. vor der ersten Frage aufgelegt) nur auf Wunsch, Standard wie bisher: weglassen
  const includeEmpty = String(query.includeEmpty ?? "").trim() === "true";

  let exclusiveStartKey: Record<string, any> | undefined;
  if (query.cursor) {
    try {
      exclusiveStartKey = JSON.parse(Buffer.from(String(query.cursor), "base64").toString("utf8"));
    } catch {
      return { error: jsonResponse(400, { message: "Invalid cursor" }) };
    }
    // Der Cursor darf nicht für fremde Mandanten oder Umfragen missbraucht werden.
    if (
      !exclusiveStartKey ||
      exclusiveStartKey.tenantId !== tenantId ||
      typeof exclusiveStartKey.responseId !== "string" ||
      typeof exclusiveStartKey.surveyStartedAt !== "string" ||
      !exclusiveStartKey.surveyStartedAt.startsWith(`${surveyId}#`)
    ) {
      return { error: jsonResponse(400, { message: "Invalid cursor" }) };
    }
  }

  return { params: { surveyId, fromIso, toIso: toIsoValue, version, exclusiveStartKey }, layout, includeEmpty };
}

function encodeCursor(key: Record<string, any>): string {
  return Buffer.from(JSON.stringify(key)).toString("base64");
}

/**
 * Cursor zum Fortsetzen nach einem Abbruch wegen Budget. Wurde in diesem Teilabruf noch nichts
 * verarbeitet, bleibt der eingehende Cursor bestehen (statt die Daten stillschweigend abzuschneiden).
 */
function resumeCursor(lastKey: Record<string, any> | undefined, params: SessionQueryParams): string | null {
  const key = lastKey ?? params.exclusiveStartKey;
  return key ? encodeCursor(key) : null;
}

/**
 * GET /survey-responses/export?surveyId&from&to[&version][&layout][&includeEmpty][&cursor]
 * Liefert ein Teilstück der CSV; bei vorhandenem Header x-next-cursor muss der Aufrufer fortsetzen.
 * Die Kopfzeile steht nur im ersten Teilstück (ohne cursor).
 * Mit layout=sessions stattdessen JSON `{ sessions: ParticipationRecord[] }` (Zellen bereits CSV-formatiert):
 * die Fragespalten stehen erst nach dem letzten Teilstück fest, deshalb baut das Frontend die Datei.
 */
async function exportCsv(
  event: AnyApiGwEvent,
  tenantId: string,
  lambdaContext: AnyLambdaContext,
): Promise<AnyResult> {
  const parsed = parseParams(event, tenantId);
  if ("error" in parsed) return parsed.error;
  const { params, layout, includeEmpty } = parsed;

  const lines: string[] = [];
  // layout=sessions: Datensätze bereits serialisiert, damit jeder nur einmal durch JSON.stringify geht.
  const records: string[] = [];
  if (layout === "answers" && !params.exclusiveStartKey) lines.push(CSV_HEADER);

  let bytes = 0;
  let sessions = 0;
  let rows = 0;
  let lastKey: Record<string, any> | undefined;
  let nextCursor: string | null = null;

  for await (const { session, key } of iterateSessions(tenantId, params)) {
    if (bytes >= CHUNK_BYTES || lambdaContext.getRemainingTimeInMillis() < MIN_REMAINING_MS) {
      nextCursor = resumeCursor(lastKey, params);
      break;
    }
    if (layout === "sessions") {
      const record = sessionToParticipationRecord(session, { includeEmpty });
      if (record) {
        const json = JSON.stringify(record);
        records.push(json);
        bytes += Buffer.byteLength(json) + 1;
        rows += 1;
      }
    } else {
      const sessionRows = sessionToCsvRows(session, { includeEmpty });
      for (const row of sessionRows) {
        lines.push(row);
        bytes += Buffer.byteLength(row) + 2;
      }
      rows += sessionRows.length;
    }
    sessions += 1;
    lastKey = key;
  }

  const body =
    layout === "sessions"
      ? `{"sessions":[${records.join(",")}]}`
      : lines.length > 0
        ? lines.join("\r\n") + "\r\n"
        : "";
  const headers: Record<string, string> = {
    ...baseHeaders,
    "Content-Type": layout === "sessions" ? "application/json" : "text/csv; charset=utf-8",
    "x-sessions": String(sessions),
    "x-rows": String(rows),
  };
  if (nextCursor) headers["x-next-cursor"] = nextCursor;

  return { statusCode: 200, headers, body };
}

function encodeSummaryCursor(tenantId: string, surveyId: string, slices: SummarySlice[]): string {
  return encodeCursor({ tenantId, surveyId, slices });
}

/** Wie beim CSV-Cursor an Mandant und Umfrage gebunden; ein fremder/manipulierter Cursor wird abgelehnt. */
function parseSummaryCursor(raw: string, tenantId: string, surveyId: string): SummarySlice[] | null {
  let payload: any;
  try {
    payload = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
  } catch {
    return null;
  }
  if (!payload || payload.tenantId !== tenantId || payload.surveyId !== surveyId || !Array.isArray(payload.slices)) {
    return null;
  }
  for (const slice of payload.slices) {
    if (typeof slice?.from !== "string" || typeof slice?.to !== "string" || typeof slice?.done !== "boolean") {
      return null;
    }
  }
  return payload.slices as SummarySlice[];
}

/**
 * GET /survey-responses/export/summary?surveyId&from&to[&cursor]
 * Teil-Aggregate (Sessions, Status, Versionen); version wird bewusst ignoriert,
 * damit der Versionsfilter im Frontend immer alle Versionen anbieten kann.
 *
 * Fragt den Zeitraum in SUMMARY_SLICE_COUNT parallelen Abschnitten ab (statt einer einzigen
 * sequenziellen Abfrage über den gesamten Zeitraum) – das verkürzt die Laufzeit bei großen
 * Datenmengen etwa um den Faktor der Slice-Anzahl. Reicht das Zeitbudget nicht für alle
 * Abschnitte, trägt jeder unfertige Abschnitt seinen eigenen Fortsetzungs-Key im Cursor; bereits
 * fertige Abschnitte werden beim nächsten Aufruf übersprungen statt erneut gelesen.
 */
async function exportSummary(
  event: AnyApiGwEvent,
  tenantId: string,
  lambdaContext: AnyLambdaContext,
): Promise<AnyResult> {
  const query = event?.queryStringParameters ?? {};
  const surveyId = String(query.surveyId ?? "").trim();
  if (!surveyId) {
    return jsonResponse(400, { message: "surveyId query parameter is required" });
  }

  const fromIso = toIso(query.from);
  const toIsoValue = toIso(query.to);
  if (!fromIso || !toIsoValue) {
    return jsonResponse(400, { message: "from and to must be valid ISO dates" });
  }
  if (fromIso > toIsoValue) {
    return jsonResponse(400, { message: "from must not be after to" });
  }

  let slices: SummarySlice[];
  if (query.cursor) {
    const parsed = parseSummaryCursor(String(query.cursor), tenantId, surveyId);
    if (!parsed) return jsonResponse(400, { message: "Invalid cursor" });
    slices = parsed;
  } else {
    slices = openSlices(fromIso, toIsoValue);
  }

  const canContinue = () => lambdaContext.getRemainingTimeInMillis() >= MIN_REMAINING_MS;
  const summary = createSummary();
  const updatedSlices = await summarizeSlices(tenantId, surveyId, slices, summary, canContinue);

  const stillOpen = updatedSlices.some((slice) => !slice.done);
  const nextCursor = stillOpen ? encodeSummaryCursor(tenantId, surveyId, updatedSlices) : null;

  // Feste Felder: Kanäle zeigt die Vorschau nicht, sie werden hier auch nicht gelesen
  return jsonResponse(200, {
    sessions: summary.sessions,
    statusCounts: summary.statusCounts,
    versions: summary.versions,
    nextCursor,
  });
}

export const handler = async (
  event: AnyApiGwEvent,
  lambdaContext: AnyLambdaContext,
): Promise<AnyResult> => {
  const method = event?.requestContext?.http?.method ?? "";
  const path = event?.requestContext?.http?.path ?? event?.rawPath ?? "";

  if (method === "OPTIONS") {
    return jsonResponse(204, "");
  }

  const { context, error } = await resolveTenantContext(event, { requireApproved: true });
  if (error || !context?.tenantId) {
    return jsonResponse(401, { message: error ?? "Unauthorized" });
  }

  if (!SURVEY_RESPONSES_TABLE_NAME) {
    return jsonResponse(500, { message: "SURVEY_RESPONSES_TABLE_NAME not configured" });
  }

  try {
    if (method === "GET" && path === "/survey-responses/export") {
      return await exportCsv(event, context.tenantId, lambdaContext);
    }
    if (method === "GET" && path === "/survey-responses/export/summary") {
      return await exportSummary(event, context.tenantId, lambdaContext);
    }
    return jsonResponse(404, { message: "Not found", method, path });
  } catch (err) {
    console.error("[survey_responses_export] unhandled error", err);
    return jsonResponse(500, { message: "Internal error" });
  }
};

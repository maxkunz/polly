/**
 * Reine CSV-Hilfsfunktionen für den Survey-Response-Export (keine AWS-Abhängigkeiten).
 * Format: siehe documentation/survey_responses_csv_export.md
 */

import { CSV_SEPARATOR, escapeCsvField, formatCsvText, neutralizeFormula } from "../../../src/utils/csv";
import {
  DEFAULT_CHANNEL,
  sessionToAnswerRecords,
  sessionVersion,
  type ExportAnswer,
  type ExportSession,
} from "../shared/answer_records";
import { knownQuestionType, type ParticipationRecord } from "../../../src/domain/report/participationCsv";

// Escape und Formelschutz liegen in src/utils/csv.ts (auch für die CSV der Einladungslinks)
export { CSV_SEPARATOR, escapeCsvField, neutralizeFormula };

export const CSV_HEADER = [
  "responseId",
  "Survey Name",
  "Survey-Version",
  "QuestionId",
  "Type",
  "answeredAt",
  "value",
  "status",
  "Channel",
].join(CSV_SEPARATOR);

// Typen und Standardkanal liegen in shared/answer_records.ts (auch für die Kunden-API)
export { DEFAULT_CHANNEL };
export type { ExportAnswer, ExportSession };

/** Formatiert den Antwortwert. boolean/number bleiben unverändert (kein Formel-Schutz für negative Zahlen). */
export function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return escapeCsvField(String(value));
  return escapeCsvField(neutralizeFormula(String(value)));
}

/** Schalter des Exports: `includeEmpty` nimmt Sitzungen ohne Antworten mit auf (Standard: weglassen). */
export interface ExportOptions {
  includeEmpty?: boolean;
}

/**
 * Eine Session ergibt eine CSV-Zeile pro Antwort, aufsteigend nach answeredAt. Ohne Antworten: keine Zeilen,
 * mit `includeEmpty` eine Zeile, in der QuestionId, Type und value leer bleiben; answeredAt trägt dann den
 * Start der Sitzung, damit sich die Zeile zeitlich zuordnen lässt.
 */
export function sessionToCsvRows(session: ExportSession, options: ExportOptions = {}): string[] {
  const records = sessionToAnswerRecords(session);
  if (records.length === 0) {
    if (!options.includeEmpty) return [];
    return [
      [
        formatCsvText(session.responseId),
        formatCsvText(session.surveyName),
        String(sessionVersion(session)),
        "",
        "",
        formatCsvText(session.startedAt),
        "",
        formatCsvText(session.status),
        formatCsvText(session.channel || DEFAULT_CHANNEL),
      ].join(CSV_SEPARATOR),
    ];
  }
  return records.map((record) =>
    [
      formatCsvText(record.responseId),
      formatCsvText(record.surveyName),
      String(record.surveyVersion),
      formatCsvText(record.questionId),
      formatCsvText(record.questionType),
      formatCsvText(record.answeredAt),
      formatValue(record.value),
      formatCsvText(record.status),
      formatCsvText(record.channel),
    ].join(CSV_SEPARATOR),
  );
}

/**
 * Teilnahmebasiert: eine Sitzung ergibt einen Datensatz mit den festen Spalten und einer Antwort je Frage
 * (Schlüssel: technischer Fragename, Typ getrennt in `types`, `unknown` entfällt). Ohne Antworten: `null`
 * (wie beim ereignisbasierten Export keine Zeile), mit `includeEmpty` ein Datensatz ohne Antworten.
 * Den Spaltenkopf `(type)name` bildet das Frontend.
 */
export function sessionToParticipationRecord(
  session: ExportSession,
  options: ExportOptions = {},
): ParticipationRecord | null {
  const entries = Object.entries(session.answers ?? {});
  if (entries.length === 0 && !options.includeEmpty) return null;

  const answers: Record<string, string> = {};
  const types: Record<string, string> = {};
  for (const [questionName, answer] of entries) {
    answers[questionName] = formatValue(answer?.value);
    const type = knownQuestionType(answer?.type);
    if (type) types[questionName] = type;
  }
  return {
    cells: [
      formatCsvText(session.responseId),
      formatCsvText(session.surveyName),
      String(sessionVersion(session)),
      formatCsvText(session.startedAt),
      formatCsvText(session.status),
      formatCsvText(session.channel || DEFAULT_CHANNEL),
    ],
    answers,
    types,
  };
}

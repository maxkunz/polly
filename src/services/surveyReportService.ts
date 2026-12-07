import { apiFetch } from "@/services/pollyApi";
import { CSV_BOM } from "@/utils/csv";
import {
	buildParticipationCsv,
	orderParticipationColumns,
	type ParticipationRecord
} from "@/domain/report/participationCsv";
import type { Survey } from "@/domain/survey/surveyTypes";

export interface ReportRange {
	surveyId: string;
	/** ISO-8601 (UTC) */
	from: string;
	/** ISO-8601 (UTC) */
	to: string;
}

export interface ReportSummary {
	sessions: number;
	statusCounts: Record<string, number>;
	/** Survey-Version → Anzahl Sitzungen */
	versions: Record<string, number>;
}

export interface ReportCallOptions {
	signal?: AbortSignal;
}

function buildQuery(range: ReportRange, extra: Record<string, string | undefined> = {}): string {
	const params = new URLSearchParams({ surveyId: range.surveyId, from: range.from, to: range.to });
	for (const [key, value] of Object.entries(extra)) {
		if (value !== undefined && value !== "") params.set(key, value);
	}
	return params.toString();
}

function mergeCounts(target: Record<string, number>, source: Record<string, number>): void {
	for (const [key, count] of Object.entries(source ?? {})) {
		target[key] = (target[key] ?? 0) + count;
	}
}

/**
 * Lädt die Vorschau in Teilen (Cursor) und führt die Teil-Aggregate zusammen.
 * onProgress liefert den Zwischenstand.
 */
export async function loadReportSummary(
	range: ReportRange,
	options: ReportCallOptions & { onProgress?: (partial: ReportSummary) => void } = {}
): Promise<ReportSummary> {
	const summary: ReportSummary = { sessions: 0, statusCounts: {}, versions: {} };
	let cursor: string | undefined;

	do {
		const response = await apiFetch(`/survey-responses/export/summary?${buildQuery(range, { cursor })}`, {
			signal: options.signal
		});
		const part = await response.json();
		summary.sessions += part.sessions ?? 0;
		mergeCounts(summary.statusCounts, part.statusCounts);
		mergeCounts(summary.versions, part.versions);
		cursor = part.nextCursor ?? undefined;
		options.onProgress?.({ ...summary });
	} while (cursor);

	return summary;
}

export interface ExportProgress {
	sessions: number;
	rows: number;
}

/** Ereignisbasiert (eine Zeile pro Antwort) oder teilnahmebasiert (eine Zeile pro Sitzung). */
export type ReportType = "events" | "participation";

type ExportOptions = ReportCallOptions & {
	version?: number | null;
	/** Sitzungen ohne Antworten mitnehmen (eine Zeile mit leeren Antwortfeldern), Standard: weglassen. */
	includeEmpty?: boolean;
	onProgress?: (progress: ExportProgress) => void;
};

/** Ruft /survey-responses/export in Teilstücken ab (Cursor im Header) und reicht jede Antwort an onPart weiter. */
async function fetchExportParts(
	range: ReportRange,
	options: ExportOptions,
	layout: "answers" | "sessions",
	onPart: (response: Response) => Promise<void>
): Promise<void> {
	const progress: ExportProgress = { sessions: 0, rows: 0 };
	let cursor: string | undefined;

	do {
		const response = await apiFetch(
			`/survey-responses/export?${buildQuery(range, {
				version: options.version != null ? String(options.version) : undefined,
				layout: layout === "sessions" ? layout : undefined,
				includeEmpty: options.includeEmpty ? "true" : undefined,
				cursor
			})}`,
			{ signal: options.signal }
		);
		await onPart(response);
		progress.sessions += Number(response.headers.get("x-sessions") ?? 0);
		progress.rows += Number(response.headers.get("x-rows") ?? 0);
		cursor = response.headers.get("x-next-cursor") ?? undefined;
		options.onProgress?.({ ...progress });
	} while (cursor);
}

/**
 * Lädt die CSV in Teilstücken und setzt sie zu einem Blob zusammen (UTF-8 mit BOM für Excel).
 * Die Kopfzeile liefert der Server nur im ersten Teilstück.
 */
export async function exportReportCsv(range: ReportRange, options: ExportOptions = {}): Promise<Blob> {
	const parts: BlobPart[] = [CSV_BOM];
	// Zähler im Header statt im Body, damit der CSV-Text unverändert zusammengesetzt werden kann.
	await fetchExportParts(range, options, "answers", async response => {
		parts.push(await response.text());
	});
	return new Blob(parts, { type: "text/csv;charset=utf-8" });
}

/** Fehler des Exports mit i18n-Schlüssel unter `report.errors` (Übersetzung in der View). */
export class ReportExportError extends Error {
	constructor(readonly code: "participationNotSupported" | "participationInvalidResponse") {
		super(code);
		this.name = "ReportExportError";
	}
}

/**
 * Teilnahmebasierter Report: sammelt alle Sitzungen (Zellen vom Server bereits formatiert) und baut die CSV erst
 * danach, weil die Fragespalten erst feststehen, wenn alle Sitzungen gelesen sind. Spaltenreihenfolge nach `survey`.
 */
export async function exportParticipationCsv(
	range: ReportRange,
	options: ExportOptions & { survey?: Survey | null } = {}
): Promise<Blob> {
	const records: ParticipationRecord[] = [];
	await fetchExportParts(range, options, "sessions", async response => {
		// Ein Backend ohne `layout=sessions` antwortet mit CSV: klar abbrechen statt mit einem JSON-Syntaxfehler.
		if (!(response.headers.get("content-type") ?? "").includes("application/json")) {
			throw new ReportExportError("participationNotSupported");
		}
		const part = await response.json();
		if (!Array.isArray(part?.sessions)) {
			throw new ReportExportError("participationInvalidResponse");
		}
		// Schleife statt push(...): bei sehr vielen Datensätzen sprengt der Spread die Argumentgrenze.
		for (const record of part.sessions as ParticipationRecord[]) records.push(record);
	});
	const columns = orderParticipationColumns(records, options.survey);
	return new Blob([CSV_BOM, buildParticipationCsv(records, columns)], { type: "text/csv;charset=utf-8" });
}

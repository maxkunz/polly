/**
 * Teilnahmebasierter CSV-Report: eine Zeile pro Sitzung, die Fragen als Spalten am Ende.
 * Die Lambda `survey_responses_export` liefert die Zellen bereits CSV-formatiert (`layout=sessions`),
 * das Frontend bildet nach dem letzten Teilabruf die Spalten und setzt die Datei zusammen.
 * Aliasfrei, weil die Lambda die Typen und den Spaltenschlüssel mitbündelt (siehe CLAUDE.md).
 * Format: siehe documentation/survey_responses_csv_export.md
 */

import { CSV_SEPARATOR, formatCsvText } from "../../utils/csv";

/** Feste Spalten vor den Fragespalten. */
export const PARTICIPATION_FIXED_HEADER = [
	"responseId",
	"Survey Name",
	"Survey-Version",
	"startedAt",
	"status",
	"Channel"
] as const;

/** Eine Sitzung, wie sie der Server im Modus `layout=sessions` liefert. */
export interface ParticipationRecord {
	/** Die festen Spalten in der Reihenfolge von PARTICIPATION_FIXED_HEADER, bereits CSV-formatiert. */
	cells: string[];
	/** Technischer Fragename → bereits CSV-formatierter Antwortwert. */
	answers: Record<string, string>;
	/** Technischer Fragename → Fragetyp, nur für Antworten mit bekanntem Typ (siehe `knownQuestionType`). */
	types?: Record<string, string>;
}

/** Eine Fragespalte: Schlüssel in `ParticipationRecord.answers` und Spaltenkopf. */
export interface ParticipationColumn {
	name: string;
	header: string;
}

/**
 * Fragetyp oder `undefined`, wenn er unbekannt ist. `survey_responses` speichert einen fehlenden Typ als
 * `"unknown"`; der zählt wie kein Typ, damit dieselbe Frage nicht unter zwei Spaltenköpfen landet.
 */
export function knownQuestionType(type: string | undefined | null): string | undefined {
	return type && type !== "unknown" ? type : undefined;
}

/** Spaltenkopf einer Frage: `(type)name`, ohne bekannten Typ nur `name`. */
export function participationColumnKey(type: string | undefined, name: string): string {
	const known = knownQuestionType(type);
	return known ? `(${known})${name}` : name;
}

interface QuestionLike {
	name: string;
	type: string;
	follow_ups?: { question?: QuestionLike }[];
}

function collectQuestions(questions: readonly QuestionLike[] | undefined, target: QuestionLike[]): void {
	for (const question of questions ?? []) {
		if (question?.name) target.push(question);
		for (const followUp of question?.follow_ups ?? []) {
			if (followUp?.question) collectQuestions([followUp.question], target);
		}
	}
}

/**
 * Fragespalten, eine je technischem Fragenamen: zuerst die Fragen der übergebenen Umfrage in Editor-Reihenfolge
 * (Folgefragen direkt hinter ihrer Frage), aber nur, wenn sie in den Daten vorkommen; danach alle übrigen
 * (z. B. gelöschte Fragen älterer Versionen) in der Reihenfolge ihres ersten Auftretens. Der Typ im Spaltenkopf
 * kommt aus der Umfrage, sonst aus der ersten Antwort mit bekanntem Typ.
 */
export function orderParticipationColumns(
	records: readonly ParticipationRecord[],
	survey?: { questions?: readonly QuestionLike[] } | null
): ParticipationColumn[] {
	const firstSeen: string[] = [];
	const dataTypes = new Map<string, string | undefined>();
	for (const record of records) {
		for (const name of Object.keys(record.answers ?? {})) {
			if (!dataTypes.has(name)) firstSeen.push(name);
			if (!dataTypes.get(name)) dataTypes.set(name, knownQuestionType(record.types?.[name]));
		}
	}

	const surveyQuestions: QuestionLike[] = [];
	collectQuestions(survey?.questions, surveyQuestions);
	const surveyTypes = new Map<string, string>();
	for (const question of surveyQuestions) {
		if (!surveyTypes.has(question.name)) surveyTypes.set(question.name, question.type);
	}

	const columns: ParticipationColumn[] = [];
	const placed = new Set<string>();
	for (const name of [...surveyQuestions.map(question => question.name), ...firstSeen]) {
		if (dataTypes.has(name) && !placed.has(name)) {
			placed.add(name);
			const type = knownQuestionType(surveyTypes.get(name)) ?? dataTypes.get(name);
			columns.push({ name, header: participationColumnKey(type, name) });
		}
	}
	return columns;
}

/** Setzt die CSV zusammen (ohne BOM): Kopfzeile, eine Zeile pro Sitzung; nicht beantwortete Fragen bleiben leer. */
export function buildParticipationCsv(
	records: readonly ParticipationRecord[],
	columns: readonly ParticipationColumn[]
): string {
	const headers = [...PARTICIPATION_FIXED_HEADER, ...columns.map(column => column.header)];
	const lines = [headers.map(formatCsvText).join(CSV_SEPARATOR)];
	for (const record of records) {
		const answers = columns.map(column => record.answers?.[column.name] ?? "");
		lines.push([...record.cells, ...answers].join(CSV_SEPARATOR));
	}
	return lines.join("\r\n") + "\r\n";
}

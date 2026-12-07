import assert from "node:assert/strict";
import {
	buildParticipationCsv,
	orderParticipationColumns,
	participationColumnKey,
	type ParticipationRecord
} from "../src/domain/report/participationCsv";

let passed = 0;

function test(name: string, fn: () => void): void {
	try {
		fn();
		passed++;
		console.log(`ok - ${name}`);
	} catch (error) {
		console.error(`FAIL - ${name}`);
		throw error;
	}
}

const survey = {
	questions: [
		{
			name: "zufrieden_aaaaaaaa",
			type: "yes_no",
			follow_ups: [{ question: { name: "warum_bbbbbbbb", type: "comment" } }]
		},
		{ name: "nps_cccccccc", type: "nps" },
		{ name: "nie_beantwortet_dddddddd", type: "rating" }
	]
};

function record(id: string, answers: Record<string, string>, types: Record<string, string> = {}): ParticipationRecord {
	return { cells: [id, "umfrage", "1", "2026-01-01T10:00:00.000Z", "completed", "flow"], answers, types };
}

test("participationColumnKey: (type)name, ohne bekannten Typ nur der Name", () => {
	assert.equal(participationColumnKey("nps", "nps_cccccccc"), "(nps)nps_cccccccc");
	assert.equal(participationColumnKey(undefined, "frage"), "frage");
	assert.equal(participationColumnKey("", "frage"), "frage");
	assert.equal(participationColumnKey("unknown", "frage"), "frage");
});

test("Spalten in Editor-Reihenfolge inkl. Folgefragen, unbekannte Fragen hinten, nie beantwortete fehlen", () => {
	const records = [
		record("r1", { nps_cccccccc: "9", alt_eeeeeeee: "A" }, { nps_cccccccc: "nps", alt_eeeeeeee: "choice" }),
		record(
			"r2",
			{ warum_bbbbbbbb: "gut", zufrieden_aaaaaaaa: "true", alt2_ffffffff: "3" },
			{ warum_bbbbbbbb: "comment", zufrieden_aaaaaaaa: "yes_no", alt2_ffffffff: "rating" }
		)
	];
	assert.deepEqual(
		orderParticipationColumns(records, survey).map(column => column.header),
		[
			"(yes_no)zufrieden_aaaaaaaa",
			"(comment)warum_bbbbbbbb",
			"(nps)nps_cccccccc",
			"(choice)alt_eeeeeeee",
			"(rating)alt2_ffffffff"
		]
	);
});

test("Dieselbe Frage mit und ohne Typ ergibt eine Spalte am Platz der Umfrage, Typ aus der Umfrage", () => {
	const records = [
		record("r1", { alt_eeeeeeee: "A", nps_cccccccc: "7" }),
		record("r2", { nps_cccccccc: "9" }, { nps_cccccccc: "nps" })
	];
	assert.deepEqual(orderParticipationColumns(records, survey), [
		{ name: "nps_cccccccc", header: "(nps)nps_cccccccc" },
		{ name: "alt_eeeeeeee", header: "alt_eeeeeeee" }
	]);
	const csv = buildParticipationCsv(records, orderParticipationColumns(records, survey));
	assert.ok(csv.endsWith(";7;A\r\n" + "r2;umfrage;1;2026-01-01T10:00:00.000Z;completed;flow;9;\r\n"));
});

test("Ohne Umfrage: Reihenfolge des ersten Auftretens, Typ aus der ersten Antwort mit Typ", () => {
	const records = [record("r1", { b: "1", a: "2" }), record("r2", { c: "3", a: "4" }, { a: "nps" })];
	assert.deepEqual(
		orderParticipationColumns(records, null).map(column => column.header),
		["b", "(nps)a", "c"]
	);
});

test("buildParticipationCsv: Kopfzeile, eine Zeile pro Sitzung, leere Zellen für fehlende Antworten", () => {
	const records = [record("r1", { n: "9" }), record("r2", { y: "true" })];
	const csv = buildParticipationCsv(records, [
		{ name: "y", header: "(yes_no)y" },
		{ name: "n", header: "(nps)n" }
	]);
	assert.equal(
		csv,
		"responseId;Survey Name;Survey-Version;startedAt;status;Channel;(yes_no)y;(nps)n\r\n" +
			"r1;umfrage;1;2026-01-01T10:00:00.000Z;completed;flow;;9\r\n" +
			"r2;umfrage;1;2026-01-01T10:00:00.000Z;completed;flow;true;\r\n"
	);
});

test("buildParticipationCsv: Sitzung ohne Antworten ergibt eine Zeile mit leeren Fragespalten", () => {
	const records = [record("r1", { n: "9" }), record("r2", {})];
	const columns = orderParticipationColumns(records, null);
	assert.deepEqual(columns.map(column => column.header), ["n"]);
	assert.equal(
		buildParticipationCsv(records, columns),
		"responseId;Survey Name;Survey-Version;startedAt;status;Channel;n\r\n" +
			"r1;umfrage;1;2026-01-01T10:00:00.000Z;completed;flow;9\r\n" +
			"r2;umfrage;1;2026-01-01T10:00:00.000Z;completed;flow;\r\n"
	);
});

test("buildParticipationCsv: Spaltenköpfe werden gequotet und gegen Formeln geschützt", () => {
	const csv = buildParticipationCsv([], [
		{ name: "a;b", header: "(comment)a;b" },
		{ name: "-x", header: "-x" }
	]);
	assert.equal(csv, `responseId;Survey Name;Survey-Version;startedAt;status;Channel;"(comment)a;b";'-x\r\n`);
});

console.log(`\n${passed} Tests bestanden`);

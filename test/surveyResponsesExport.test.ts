import assert from "node:assert/strict";
import {
	CSV_HEADER,
	escapeCsvField,
	formatValue,
	neutralizeFormula,
	sessionToCsvRows,
	sessionToParticipationRecord
} from "../amplify/functions/survey_responses_export/csv";
import { addToSummary, buildTimeSlices, createSummary } from "../amplify/functions/shared/session_summary";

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

test("Header entspricht der Spezifikation plus status und Channel", () => {
	assert.equal(CSV_HEADER, "responseId;Survey Name;Survey-Version;QuestionId;Type;answeredAt;value;status;Channel");
});

test("escapeCsvField quotet Trennzeichen, Anführungszeichen und Zeilenumbrüche", () => {
	assert.equal(escapeCsvField("einfach"), "einfach");
	assert.equal(escapeCsvField("a;b"), '"a;b"');
	assert.equal(escapeCsvField('sagt "hi"'), '"sagt ""hi"""');
	assert.equal(escapeCsvField("zeile1\nzeile2"), '"zeile1\nzeile2"');
});

test("neutralizeFormula stellt bei Formelzeichen ein Hochkomma voran", () => {
	for (const text of ["=1+1", "+1", "-1", "@x", "\tx", "\rx"]) {
		assert.equal(neutralizeFormula(text), `'${text}`);
	}
	assert.equal(neutralizeFormula("normal"), "normal");
});

test("formatValue behandelt boolean, number, string und leere Werte", () => {
	assert.equal(formatValue(true), "true");
	assert.equal(formatValue(false), "false");
	assert.equal(formatValue(9), "9");
	assert.equal(formatValue(-3), "-3");
	assert.equal(formatValue("=SUM(A1)"), "'=SUM(A1)");
	assert.equal(formatValue("a;b"), '"a;b"');
	assert.equal(formatValue(null), "");
	assert.equal(formatValue(undefined), "");
});

test("sessionToCsvRows sortiert nach answeredAt und liefert pro Antwort eine Zeile", () => {
	const rows = sessionToCsvRows({
		responseId: "conv-1",
		surveyName: "kunde_1234",
		surveyVersion: 3,
		status: "completed",
		answers: {
			comment_b: { type: "comment", value: "gut; danke", answeredAt: "2026-01-01T10:00:02.000Z" },
			nps_a: { type: "nps", value: 9, answeredAt: "2026-01-01T10:00:01.000Z" }
		}
	});
	assert.deepEqual(rows, [
		"conv-1;kunde_1234;3;nps_a;nps;2026-01-01T10:00:01.000Z;9;completed;flow",
		'conv-1;kunde_1234;3;comment_b;comment;2026-01-01T10:00:02.000Z;"gut; danke";completed;flow'
	]);
});

test("Channel: web aus der Sitzung, ohne Feld flow; fehlende Version ist 1", () => {
	const answers = { q: { type: "yes_no", value: true, answeredAt: "2026-01-01T10:00:00.000Z" } };
	assert.deepEqual(sessionToCsvRows({ responseId: "r-web", status: "completed", channel: "web", answers }), [
		"r-web;;1;q;yes_no;2026-01-01T10:00:00.000Z;true;completed;web"
	]);
	assert.deepEqual(sessionToCsvRows({ responseId: "r-flow", status: "partial", answers }), [
		"r-flow;;1;q;yes_no;2026-01-01T10:00:00.000Z;true;partial;flow"
	]);
});

test("Session ohne Antworten ergibt keine Zeilen", () => {
	assert.deepEqual(sessionToCsvRows({ responseId: "x", answers: {} }), []);
	assert.deepEqual(sessionToCsvRows({ responseId: "x" }), []);
});

test("Session ohne Antworten mit includeEmpty: eine Zeile, Fragefelder leer, answeredAt = Start, übrige Zellen geschützt", () => {
	assert.deepEqual(
		sessionToCsvRows(
			{ responseId: "conv-1", surveyName: "=kunde", surveyVersion: "2", status: "timed_out", answers: {} },
			{ includeEmpty: true }
		),
		["conv-1;'=kunde;2;;;;;timed_out;flow"]
	);
	assert.deepEqual(sessionToCsvRows({ responseId: "r-web", channel: "web", status: "completed" }, { includeEmpty: true }), [
		"r-web;;1;;;;;completed;web"
	]);
	assert.deepEqual(
		sessionToCsvRows(
			{ responseId: "conv-2", status: "timed_out", startedAt: "2026-01-01T09:59:58.000Z", answers: {} },
			{ includeEmpty: true }
		),
		["conv-2;;1;;;2026-01-01T09:59:58.000Z;;timed_out;flow"]
	);
	// Mit Antworten ändert der Schalter nichts
	const answers = { q: { type: "yes_no", value: true, answeredAt: "2026-01-01T10:00:00.000Z" } };
	assert.deepEqual(
		sessionToCsvRows({ responseId: "r", status: "partial", answers }, { includeEmpty: true }),
		sessionToCsvRows({ responseId: "r", status: "partial", answers })
	);
});

test("sessionToParticipationRecord: feste Zellen, Antworten je Fragename, Typ getrennt (unknown entfällt)", () => {
	const record = sessionToParticipationRecord({
		responseId: "conv-1",
		surveyName: "kunde_1234",
		surveyVersion: "2",
		status: "completed",
		startedAt: "2026-01-01T10:00:00.000Z",
		answers: {
			nps_a: { type: "nps", value: 9, answeredAt: "2026-01-01T10:00:01.000Z" },
			comment_b: { type: "comment", value: "=SUM(A1); ok", answeredAt: "2026-01-01T10:00:02.000Z" },
			ohne_typ: { value: true },
			unbekannt: { type: "unknown", value: 3 }
		}
	});
	assert.deepEqual(record, {
		cells: ["conv-1", "kunde_1234", "2", "2026-01-01T10:00:00.000Z", "completed", "flow"],
		answers: { nps_a: "9", comment_b: `"'=SUM(A1); ok"`, ohne_typ: "true", unbekannt: "3" },
		types: { nps_a: "nps", comment_b: "comment" }
	});
});

test("sessionToParticipationRecord: Kanal web, fehlende Version 1, ohne Antworten null", () => {
	const record = sessionToParticipationRecord({
		responseId: "r-web",
		channel: "web",
		answers: { q: { type: "yes_no", value: false } }
	});
	assert.deepEqual(record?.cells, ["r-web", "", "1", "", "", "web"]);
	assert.equal(sessionToParticipationRecord({ responseId: "x", answers: {} }), null);
	assert.equal(sessionToParticipationRecord({ responseId: "x" }), null);
});

test("sessionToParticipationRecord mit includeEmpty: Datensatz ohne Antworten statt null", () => {
	const expected = {
		cells: ["conv-1", "kunde_1234", "1", "2026-01-01T10:00:00.000Z", "timed_out", "flow"],
		answers: {},
		types: {}
	};
	const session = { responseId: "conv-1", surveyName: "kunde_1234", status: "timed_out", startedAt: "2026-01-01T10:00:00.000Z" };
	assert.deepEqual(sessionToParticipationRecord({ ...session, answers: {} }, { includeEmpty: true }), expected);
	assert.deepEqual(sessionToParticipationRecord(session, { includeEmpty: true }), expected);
});

test("addToSummary zählt Sessions, Status und Versionen", () => {
	const summary = createSummary();
	addToSummary(summary, {
		responseId: "1",
		surveyVersion: 2,
		status: "completed",
		answers: { a: {}, b: {} }
	});
	addToSummary(summary, { responseId: "2", surveyVersion: 2, status: "partial", answers: { a: {} } });
	addToSummary(summary, { responseId: "3", status: "timed_out" });
	assert.equal(summary.sessions, 3);
	assert.deepEqual(summary.statusCounts, { completed: 1, partial: 1, timed_out: 1 });
	assert.deepEqual(summary.versions, { "2": 2, "1": 1 });
});

test("buildTimeSlices deckt den Zeitraum lückenlos und ohne Überlappung ab", () => {
	const slices = buildTimeSlices("2026-01-01T00:00:00.000Z", "2026-01-31T23:59:59.999Z", 10);
	assert.equal(slices.length, 10);
	assert.equal(slices[0].from, "2026-01-01T00:00:00.000Z");
	assert.equal(slices[slices.length - 1].to, "2026-01-31T23:59:59.999Z");
	for (let i = 1; i < slices.length; i++) {
		const prevEndMs = Date.parse(slices[i - 1].to);
		const curStartMs = Date.parse(slices[i].from);
		assert.equal(curStartMs, prevEndMs + 1, `Slice ${i} muss direkt nach dem vorherigen beginnen`);
	}
});

test("buildTimeSlices erzeugt bei kurzen Zeiträumen weniger, aber gültige Abschnitte", () => {
	const slices = buildTimeSlices("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.002Z", 10);
	assert.ok(slices.length <= 4, "nicht mehr Slices als Millisekunden im Zeitraum");
	for (const slice of slices) {
		assert.ok(Date.parse(slice.from) <= Date.parse(slice.to), "jeder Slice muss from <= to haben");
	}
	assert.equal(slices[0].from, "2026-01-01T00:00:00.000Z");
	assert.equal(slices[slices.length - 1].to, "2026-01-01T00:00:00.002Z");
});

test("buildTimeSlices mit identischem from/to ergibt genau einen Slice", () => {
	const slices = buildTimeSlices("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", 10);
	assert.deepEqual(slices, [{ from: "2026-01-01T00:00:00.000Z", to: "2026-01-01T00:00:00.000Z" }]);
});

console.log(`\n${passed} Tests bestanden`);

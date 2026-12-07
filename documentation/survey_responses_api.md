# Survey Responses API – Dokumentation

Diese API dient der Erfassung und Auswertung von Umfrageergebnissen (Survey Responses). Sie wird primär aus **Genesys Cloud Inbound/Outbound Flows** während eines laufenden Telefonats aufgerufen, kann aber auch von Frontend- und Reporting-Systemen (z. B. Admin-Dashboard) abgefragt werden.

> Für Kunden gibt es zusätzlich die Reporting-Route `GET /ext/v1/reporting/data` mit Anmeldung per Client Credentials, siehe [polly_customer_api.md](polly_customer_api.md#5-api-1-reporting). Sie nutzt dieselben Sitzungsdaten wie der CSV-Export.

---

## 1. Architektur & Konzepte

### 1.1 Datenspeicherung (DynamoDB)
Das System nutzt zwei DynamoDB-Tabellen:

1. **`SurveyResponsesTable` (Rohdaten pro Anruf-Session)**
   - **Partition Key (PK):** `tenantId` (String)
   - **Sort Key (SK):** `responseId` (String, entspricht der Genesys `conversationId`)
   - **GSI `byTenantSurvey`:** PK `tenantId`, SK `surveyStartedAt` (`${surveyId}#${ISO-Timestamp}`) für chronologische Abfragen und Paginierung.
   - **GSI `byStatus`:** PK `status`, SK `updatedAt` für das automatische Cleanup von verlassenen Sessions.

2. **`SurveyAggregatesTable` (Echtzeit-Statistiken pro Frage)**
   - **Partition Key (PK):** `tenantSurveyId` (`${tenantId}#${surveyId}`)
   - **Sort Key (SK):** `questionName` (unveränderlicher Bezeichner der Frage)
   - Ermöglicht O(1)-Abfragen von aggregierten Kennzahlen (Durchschnittswerte, Häufigkeitsverteilung) ohne Scan über alle Einzelsessions.

Der Web-Kanal schreibt in dieselben beiden Tabellen und hat zusätzlich die Tabelle `InvitationTokens` für benutzte Einmal-Einladungen, siehe [polly_web.md](polly_web.md).

### 1.2 Session-Lifecycle & Status
Ein Anrufer kann eine Umfrage jederzeit abbrechen (Auflegen). Daher meldet der Flow den Start der Umfrage und speichert danach jede Antwort inkrementell per Upsert:

```
[Start der Umfrage] ───► Status: partial (answers {})
(vor der Begrüßung)         │
[Antworten] ───────────► answers wächst, Status bleibt partial
                            │
       ┌────────────────────┴────────────────────┐
       ▼                                         ▼
[Letzte Frage beantwortet]              [Anrufer legt auf]
(isCompleted: true gesendet)             (inaktiv > 30 Min.)
       │                                         │
       ▼                                         ▼
Status: completed                       Status: timed_out
                                        (automatisch via Cleanup-Lambda)
```

- **`partial`**: Die Session ist aktiv oder wurde vorzeitig abgebrochen.
- **`completed`**: Der Flow hat die Umfrage regulär mit `isCompleted: true` beendet.
- **`timed_out`**: Die Session verblieb länger als 30 Minuten im Zustand `partial` und wurde durch die periodische Cleanup-Lambda (alle 15 Minuten) als abgebrochen markiert.

**Verhalten des Bot-Flows** (`src/templates/genesys/botFlowStructure.yaml`):
- **Start:** Nach dem Lesen der Umfrage und vor der Begrüßung ruft der Flow die Data Action einmal ohne Frage auf (`questionName`, `questionType`, `value` als `""`, `isCompleted: false`, Timeout 2 s, Fehler und Zeitüberschreitung werden ignoriert, damit der Anrufer die Begrüßung nicht verzögert hört). So gibt es auch für Anrufer, die vor der ersten Antwort auflegen, eine Sitzung (ohne Antworten, später `timed_out`).
- **Optionale Frage ohne Antwort** (keine Eingabe bzw. nichts erkannt nach allen Wiederholungen): `value: "not answered"`, der Flow fährt mit der Standard-Folgefrage fort.
- **Pflichtfrage ohne Antwort:** Der Flow sendet `value: "not answered"` (`isCompleted: false`) und beendet die Umfrage mit dem Abschiedstext. Die Sitzung bleibt `partial` und wird `timed_out`, gilt also nicht als abgeschlossen.
- Legt der Anrufer auf, endet der Bot-Flow sofort; es wird nichts mehr gesendet.

> **Hinweis:** Trifft nach einem `timed_out` noch eine weitere Antwort (`questionName` + `value`, ohne `isCompleted: true`) für dieselbe `conversationId` ein, wird diese trotzdem in `answers` gespeichert; der Status bleibt aber auf `timed_out` stehen (kein automatischer Rücksprung zu `partial`). Ein späterer Aufruf mit `isCompleted: true` setzt den Status dagegen immer auf `completed`, auch wenn die Session zuvor bereits `timed_out` war.

---

## 2. Authentifizierung & Mandantentrennung

Jeder Request muss authentifiziert sein. Die Tenant-Zuordnung (`tenantId`) erfolgt serverseitig automatisch über das `Authorization`-Token.

### Authentifizierungsarten
1. **Genesys Cloud Flow (Bearer Token):**
   - Header: `Authorization: Bearer <GENESYS_BEARER_TOKEN>`
   - Header: `x-genesys-region: <REGION>` (z. B. `mypurecloud.de` oder `usw2.pure.cloud`). Fehlt der Header, gilt die Backend-Umgebungsvariable `GENESYS_REGION` bzw. `mypurecloud.de`.
   - Erlaubt sind nur die bekannten Genesys-Cloud-Regionen (`amplify/functions/shared/genesys_regions.ts`, entspricht `PureCloudRegionHosts` des Genesys-SDK). Andere Werte werden mit `401` (`Unsupported Genesys region`) abgelehnt, ohne dass das Backend den Host aufruft.
2. **Cognito User Pool (Admin/Web-UI):**
   - Header: `Authorization: Bearer <COGNITO_ACCESS_TOKEN>`
   - Es wird ausschließlich ein **Access Token** akzeptiert (`token_use: "access"`); ein Cognito **ID Token** (`token_use: "id"`) wird abgelehnt.
   - Anhand des JWT-Issuers (`iss`-Claim) wird automatisch erkannt, ob es sich um ein Cognito- oder ein Genesys-Token handelt; `x-genesys-region` ist für den Cognito-Pfad nicht erforderlich.

### Basis-URL
```text
https://<amplify-api-domain>/api
```

`/api` ist das Default-Präfix. Amplify Hosting leitet es per Rewrite-Regel (Konsole, gilt app-weit) auf das API Gateway der Umgebung weiter. Laufen mehrere Branches in einer Amplify-App, bekommt jeder Branch ein eigenes Präfix über die Branch-Umgebungsvariable `VITE_API_PREFIX` (z. B. `/api_websurveys`) und eine eigene Rewrite-Regel `/api_websurveys/<*>` → API Gateway des Branches. Das Präfix wirkt beim Build: Frontend-Aufrufe, Onboarding und die URL der Data Action, die das Setup anlegt (`<domain><präfix>/survey-responses`).

---

## 3. Fragetypen & Wertebereiche

Das Feld `questionName` ist der unveränderliche technische Bezeichner der Frage aus der Umfragedefinition.

| `questionType` | Erwarteter `value`-Typ | Beispiel | Aggregation in `SurveyAggregatesTable` |
| :--- | :--- | :--- | :--- |
| `yes_no` | `boolean` | `true` / `false` | `counts.true`, `counts.false`, `totalResponses` |
| `nps` | `number` (0–10 Ganzzahl) | `9` | `counts["9"]`, `sum`, `totalResponses` |
| `rating` | `number` (Ganzzahl, z. B. 0–5 oder 0–8) | `4` | `counts["4"]`, `sum`, `totalResponses` |
| `choice` | `string` (Label der gewählten Option) | `"Dashboard-Analysen"` | `counts["Dashboard-Analysen"]`, `totalResponses` |
| `comment` | `string` (transkribierter Text) | `"Sehr freundlich"` | Nur `totalResponses` (keine Häufigkeitsverteilung) |

> **Kanal (`channel`) und `tokenId`:** Sitzungen aus dem Architect Flow (`POST /survey-responses`) haben kein Feld `channel` (gelesen als `flow`). Sitzungen der Web-Umfrage (`POST /web-survey/submit`, siehe [polly_web.md](polly_web.md)) werden direkt mit `status: "completed"`, `channel: "web"` und `tokenId` (= `token_id` der Einladung) gespeichert; `responseId` ist dort eine zufällige UUID. `channel` erscheint im CSV-Export als letzte Spalte `Channel`.

> Bei `choice` kennt das flow-optimierte JSON (siehe @survey_translator_for_flow.md) keine Options-IDs mehr, sondern nur noch die Labels der Auswahlmöglichkeiten - der Flow kann daher nur das Label als `value` senden, keine ID.

---

## 4. Endpunkte

### 4.1 POST `/survey-responses`
Speichert eine einzelne Antwort oder schließt die Session ab. Führt einen atomaren Upsert in `SurveyResponsesTable` und aktualisiert `SurveyAggregatesTable`.

#### Request Headers
```http
Authorization: Bearer <TOKEN>
x-genesys-region: mypurecloud.de
Content-Type: application/json
```

#### Request Body
```typescript
interface SubmitSurveyAnswerBody {
  conversationId: string;    // Genesys Conversation ID (Pflicht)
  surveyId: string;          // Eindeutige ID der Umfrage (Pflicht)
  surveyName?: string;       // Technischer Name der Umfrage
  surveyVersion?: number;    // Version der Umfrage (Standard: 1; Ganzzahl-Strings werden als Zahl gespeichert, Unlesbares als 1)
  questionName?: string;     // Technischer Name der Frage (Pflicht, falls isCompleted nicht true)
  questionType?: "rating" | "nps" | "choice" | "yes_no" | "comment";
  value?: any;               // Antwortwert (boolean, number oder string)
  isCompleted?: boolean;     // true bei der letzten Frage oder Abschluss-Aufruf
}
```

> **Hinweis:** `surveyName` und `surveyVersion` werden bei **jedem** Aufruf neu geschrieben, nicht nur beim ersten. Wird `surveyName` bei einem späteren Aufruf für dieselbe `conversationId` weggelassen, wird der zuvor gespeicherte Name mit `""` überschrieben; wird `surveyVersion` weggelassen, fällt sie auf den Standardwert `1` zurück und überschreibt damit einen zuvor gespeicherten anderen Wert. Es empfiehlt sich daher, beide Felder bei jedem Aufruf innerhalb derselben Session konsistent mitzuschicken.

> **Hinweis:** Ohne `questionName` (fehlend, `""` oder nur Leerzeichen), ohne `value` (fehlend, `null` oder `""`) und ohne `isCompleted: true` ist der Aufruf der **Start der Umfrage**: Die Session wird angelegt (`status: partial`, `answers: {}`, `startedAt`), bei einer bestehenden ändern sich nur `updatedAt`, `surveyId`, `surveyName` und `surveyVersion`. `startedAt` und der Indexschlüssel `surveyStartedAt` bleiben dagegen erhalten: Startet in derselben Conversation eine zweite Umfrage, trägt die Session danach deren `surveyId`, bleibt im Export aber der ersten Umfrage zugeordnet. Ein `value` ohne `questionName` wird mit `400` abgelehnt, damit eine Antwort nicht stillschweigend verloren geht. `questionName` wird unverändert gespeichert (nicht getrimmt). Aggregate werden nur mit `questionName` und `value` fortgeschrieben.

#### Beispiel 1: Antwort auf Einzelfrage während des Telefonats
```http
POST /survey-responses HTTP/1.1
Content-Type: application/json

{
  "conversationId": "4f9d2a60-9d21-4f4c-bf6b-734ebda99d91",
  "surveyId": "1718e427-0661-4716-95f5-4b1e4bc0233a",
  "surveyName": "kundenzufriedenheit_2026",
  "surveyVersion": 2,
  "questionName": "nps_ce9b05b7",
  "questionType": "nps",
  "value": 9,
  "isCompleted": false
}
```

#### Beispiel 2: Letzte Frage mit Session-Abschluss
```http
POST /survey-responses HTTP/1.1
Content-Type: application/json

{
  "conversationId": "4f9d2a60-9d21-4f4c-bf6b-734ebda99d91",
  "surveyId": "1718e427-0661-4716-95f5-4b1e4bc0233a",
  "surveyName": "kundenzufriedenheit_2026",
  "surveyVersion": 2,
  "questionName": "kommentar_e80f5583",
  "questionType": "comment",
  "value": "Sehr schnelle und kompetente Hilfe am Telefon.",
  "isCompleted": true
}
```

#### Beispiel 3: Start der Umfrage (vor der Begrüßung)
```http
POST /survey-responses HTTP/1.1
Content-Type: application/json

{
  "conversationId": "4f9d2a60-9d21-4f4c-bf6b-734ebda99d91",
  "surveyId": "1718e427-0661-4716-95f5-4b1e4bc0233a",
  "surveyName": "kundenzufriedenheit_2026",
  "surveyVersion": 2,
  "questionName": "",
  "questionType": "",
  "value": "",
  "isCompleted": false
}
```

#### Response (200 OK)
```json
{
  "message": "Saved successfully",
  "session": {
    "tenantId": "org-tenant-123",
    "responseId": "4f9d2a60-9d21-4f4c-bf6b-734ebda99d91",
    "surveyId": "1718e427-0661-4716-95f5-4b1e4bc0233a",
    "surveyName": "kundenzufriedenheit_2026",
    "surveyVersion": 2,
    "status": "completed",
    "startedAt": "2026-09-04T13:00:10.123Z",
    "updatedAt": "2026-09-04T13:01:45.678Z",
    "completedAt": "2026-09-04T13:01:45.678Z",
    "surveyStartedAt": "1718e427-0661-4716-95f5-4b1e4bc0233a#2026-09-04T13:00:10.123Z",
    "answers": {
      "nps_ce9b05b7": {
        "type": "nps",
        "value": 9,
        "answeredAt": "2026-09-04T13:00:10.123Z"
      },
      "kommentar_e80f5583": {
        "type": "comment",
        "value": "Sehr schnelle und kompetente Hilfe am Telefon.",
        "answeredAt": "2026-09-04T13:01:45.678Z"
      }
    }
  }
}
```

#### Prüfung der Umfrage

Antworten werden nur zu Umfragen des eigenen Mandanten gespeichert. Die Reihenfolge der Prüfungen:

1. `surveyId` muss eine UUID sein, sonst `400`.
2. Läuft für die Umfrage ein Lösch-Job, kommt `200 { "ignored": true }` zurück und es wird nichts gespeichert. Der Flow läuft so nicht in den Fehlerpfad.
3. Die Zeile `survey_<id>` muss in der Umfrage-Data-Table des Mandanten existieren. Geprüft wird nur die Zeile, nicht der Prod-Stand, weil der Flow über die Test-Rufnummer `Stage` abspielt. Fehlt die Zeile, kommt `404` und es wird nichts gespeichert.

Das Backend liest die Zeile mit den Client Credentials des Mandanten und merkt sich das Ergebnis pro Lambda-Instanz, um das Genesys-Rate-Limit zu schonen: Umfrage vorhanden 30 min, nicht vorhanden 5 min, Prüfung fehlgeschlagen 60 s. Eine gerade gelöschte Umfrage kann daher noch bis zu 30 min Antworten annehmen; dagegen schützt der Lösch-Job aus Schritt 2.

Ist das Ergebnis unklar, wird die Antwort **trotzdem gespeichert** (fail-open), damit keine echten Antworten aus laufenden Anrufen verloren gehen:
* Vorübergehende Fehler (Genesys 429/5xx, Timeout, Netzwerk) werden als Warnung geloggt.
* Konfigurationsfehler (Credentials oder `surveyDataTableId` fehlen im Mandanteneintrag, Token-Abruf abgelehnt, 401/403 auf die Zeile) werden als Fehler mit dem festen Text `SURVEY_CHECK_CONFIG_ERROR` geloggt. In diesem Zustand ist die Prüfung für den Mandanten wirkungslos. Empfehlung: in CloudWatch einen Metric Filter auf `SURVEY_CHECK_CONFIG_ERROR` in der Log-Gruppe der Lambda `survey_responses` mit Alarm einrichten.

Ein Fehler wird pro Instanz nur einmal je Cache-Dauer geloggt.

#### Fehlerantworten

| Status | Body | Ursache |
|---|---|---|
| `400` | `{ "message": "Invalid JSON body" }` | Body ist kein JSON. |
| `400` | `{ "message": "conversationId and surveyId are required" }` | Pflichtfeld fehlt. |
| `400` | `{ "message": "questionName is required when value is set" }` | `value` gesetzt, aber `questionName` fehlt oder ist leer. |
| `400` | `{ "message": "surveyId must be a UUID" }` | `surveyId` ist keine UUID. |
| `401` | `{ "message": "…" }` | Token fehlt oder ist ungültig, Mandant unbekannt oder nicht freigegeben. |
| `404` | `{ "message": "Survey not found", "code": "survey_not_found" }` | Umfrage existiert nicht in der Data Table des Mandanten. |

---

### 4.2 GET `/survey-responses/aggregates`
Liefert die vorberechneten Aggregat-Daten aller Fragen einer Umfrage für den Mandanten. Geeignet für Dashboard-Kacheln, Diagramme und Kennzahlen-Übersichten.

#### Query Parameters
| Parameter | Typ | Pflicht | Beschreibung |
| :--- | :--- | :--- | :--- |
| `surveyId` | `string` | **Ja** | Eindeutige ID der Umfrage |

#### Beispiel Request
```http
GET /survey-responses/aggregates?surveyId=1718e427-0661-4716-95f5-4b1e4bc0233a HTTP/1.1
Authorization: Bearer <TOKEN>
x-genesys-region: mypurecloud.de
```

#### Response (200 OK)
```json
{
  "surveyId": "1718e427-0661-4716-95f5-4b1e4bc0233a",
  "tenantId": "org-tenant-123",
  "items": [
    {
      "tenantSurveyId": "org-tenant-123#1718e427-0661-4716-95f5-4b1e4bc0233a",
      "questionName": "ja_oder_nein_46d4db2f",
      "questionType": "yes_no",
      "surveyId": "1718e427-0661-4716-95f5-4b1e4bc0233a",
      "surveyName": "kundenzufriedenheit_2026",
      "tenantId": "org-tenant-123",
      "totalResponses": 142,
      "updatedAt": "2026-09-04T13:01:45.678Z",
      "counts": {
        "true": 118,
        "false": 24
      }
    },
    {
      "tenantSurveyId": "org-tenant-123#1718e427-0661-4716-95f5-4b1e4bc0233a",
      "questionName": "nps_ce9b05b7",
      "questionType": "nps",
      "surveyId": "1718e427-0661-4716-95f5-4b1e4bc0233a",
      "surveyName": "kundenzufriedenheit_2026",
      "tenantId": "org-tenant-123",
      "totalResponses": 139,
      "sum": 1195,
      "updatedAt": "2026-09-04T13:01:45.678Z",
      "counts": {
        "7": 12,
        "8": 35,
        "9": 52,
        "10": 40
      }
    },
    {
      "tenantSurveyId": "org-tenant-123#1718e427-0661-4716-95f5-4b1e4bc0233a",
      "questionName": "kommentar_e80f5583",
      "questionType": "comment",
      "surveyId": "1718e427-0661-4716-95f5-4b1e4bc0233a",
      "surveyName": "kundenzufriedenheit_2026",
      "tenantId": "org-tenant-123",
      "totalResponses": 64,
      "updatedAt": "2026-09-04T13:01:45.678Z"
    }
  ]
}
```

> **Berechnungshinweise für das Reporting:**
> - **Durchschnitt (Rating/NPS):** `avg = item.sum / item.totalResponses`
> - **NPS-Score (% Promotoren - % Detektoren):** Kann anhand von `item.counts` (Promotoren: 9–10, Passive: 7–8, Detektoren: 0–6) errechnet werden.

> **Hinweis zur Zählung:** Jeder POST-Aufruf mit `questionName` + `value` erhöht `totalResponses` (und ggf. `sum`/`counts`) für diese Frage um 1, unabhängig davon, ob für diese `conversationId` bereits einmal eine Antwort auf dieselbe Frage gesendet wurde. Ein erneutes Senden (z. B. bei einem Retry oder wenn eine Frage im Flow wiederholt wird) führt also zu einer doppelten Zählung in den Aggregaten - in den Rohdaten (`SurveyResponsesTable`) wird die Antwort pro `questionName` dagegen überschrieben; dort bleibt nur der letzte Wert erhalten.

---

### 4.3 GET `/survey-responses/raw`
Liefert Rohdaten-Sessions einer Umfrage sortiert nach Startzeit (neueste zuerst). Unterstützt Filterung nach Status sowie Cursor-basierte Paginierung.

#### Query Parameters
| Parameter | Typ | Pflicht | Standard | Beschreibung |
| :--- | :--- | :--- | :--- | :--- |
| `surveyId` | `string` | **Ja** | - | Eindeutige ID der Umfrage |
| `status` | `string` | Nein | alle | Filtert nach Session-Status (`completed`, `partial`, `timed_out`) |
| `limit` | `number` | Nein | `50` | Anzahl Einträge pro Seite (min. `1`, max. `200`) |
| `cursor` | `string` | Nein | - | Base64-kodierter Cursor für die nächste Seite (`nextCursor`) |

#### Beispiel Request
```http
GET /survey-responses/raw?surveyId=1718e427-0661-4716-95f5-4b1e4bc0233a&status=completed&limit=2 HTTP/1.1
Authorization: Bearer <TOKEN>
x-genesys-region: mypurecloud.de
```

#### Response (200 OK)
```json
{
  "items": [
    {
      "tenantId": "org-tenant-123",
      "responseId": "conv-987123",
      "surveyId": "1718e427-0661-4716-95f5-4b1e4bc0233a",
      "surveyName": "kundenzufriedenheit_2026",
      "surveyVersion": 2,
      "status": "completed",
      "startedAt": "2026-09-04T14:10:00.000Z",
      "updatedAt": "2026-09-04T14:11:30.000Z",
      "completedAt": "2026-09-04T14:11:30.000Z",
      "surveyStartedAt": "1718e427-0661-4716-95f5-4b1e4bc0233a#2026-09-04T14:10:00.000Z",
      "answers": {
        "nps_ce9b05b7": {
          "type": "nps",
          "value": 10,
          "answeredAt": "2026-09-04T14:10:20.000Z"
        }
      }
    }
  ],
  "nextCursor": "eyd0ZW5hbnRJZCc6J29yZy0xMjMnLCdzdXJ2ZXlTdGFydGVkQXQnOic...=="
}
```

> **Paginierungs-Workflow:**
> Wenn `nextCursor` nicht `null` ist, kann der Wert im nächsten Request als `&cursor=<nextCursor>` übergeben werden, um die nächste Seite abzurufen.

> **Hinweis zum `status`-Filter:** `limit` begrenzt die Anzahl der aus der Tabelle gelesenen Einträge, bevor der optionale `status`-Filter angewendet wird. Eine Seite kann dadurch weniger Einträge enthalten als `limit` (oder sogar leer sein), obwohl `nextCursor` weiterhin gesetzt ist - es lohnt sich also, bei aktivem Filter so lange nachzublättern, bis `nextCursor` `null` ist, auch wenn eine Seite leer war.

---

### 4.4 GET `/survey-responses/session`
Gibt die Detaildaten einer einzelnen Anruf-Session anhand der Genesys `conversationId` zurück.

#### Query Parameters
| Parameter | Typ | Pflicht | Beschreibung |
| :--- | :--- | :--- | :--- |
| `conversationId` | `string` | **Ja** | Genesys Conversation ID |

#### Beispiel Request
```http
GET /survey-responses/session?conversationId=4f9d2a60-9d21-4f4c-bf6b-734ebda99d91 HTTP/1.1
Authorization: Bearer <TOKEN>
x-genesys-region: mypurecloud.de
```

#### Response (200 OK)
```json
{
  "item": {
    "tenantId": "org-tenant-123",
    "responseId": "4f9d2a60-9d21-4f4c-bf6b-734ebda99d91",
    "surveyId": "1718e427-0661-4716-95f5-4b1e4bc0233a",
    "surveyName": "kundenzufriedenheit_2026",
    "surveyVersion": 2,
    "status": "completed",
    "startedAt": "2026-09-04T13:00:10.123Z",
    "updatedAt": "2026-09-04T13:01:45.678Z",
    "completedAt": "2026-09-04T13:01:45.678Z",
    "surveyStartedAt": "1718e427-0661-4716-95f5-4b1e4bc0233a#2026-09-04T13:00:10.123Z",
    "answers": {
      "ja_oder_nein_46d4db2f": {
        "type": "yes_no",
        "value": true,
        "answeredAt": "2026-09-04T13:00:15.000Z"
      },
      "nps_ce9b05b7": {
        "type": "nps",
        "value": 9,
        "answeredAt": "2026-09-04T13:00:40.000Z"
      },
      "kommentar_e80f5583": {
        "type": "comment",
        "value": "Supportmitarbeiter war sehr hilfsbereit.",
        "answeredAt": "2026-09-04T13:01:45.000Z"
      }
    }
  }
}
```

---

### 4.5 GET `/survey-responses/export` und `/survey-responses/export/summary`
Export der Antworten einer Umfrage als CSV (Lambda `survey_responses_export`, nur lesender Zugriff). Fachliche Beschreibung, Format und UI: siehe [survey_responses_csv_export.md](survey_responses_csv_export.md).

Beide Endpunkte arbeiten in **Teilabrufen**: Eine Antwort enthält höchstens ca. 4 MB bzw. wird nach ca. 20 s abgeschlossen (Lambda-Antwort max. 6 MB, HTTP-API-Timeout 30 s). Setzt der Aufrufer mit dem Cursor fort, bis kein Cursor mehr geliefert wird, erhält er alle Daten genau einmal. Ein Teilabruf endet immer an einer Session-Grenze.

#### Query Parameters
| Parameter | Typ | Pflicht | Beschreibung |
| :--- | :--- | :--- | :--- |
| `surveyId` | `string` | **Ja** | ID der Umfrage |
| `from` | ISO-8601 | **Ja** | Beginn des Zeitraums (inklusive), bezogen auf den **Session-Start** |
| `to` | ISO-8601 | **Ja** | Ende des Zeitraums (inklusive), muss `>= from` sein |
| `version` | `integer` | Nein | Nur Sessions dieser `surveyVersion` (nur `/export`, `/export/summary` ignoriert den Parameter) |
| `layout` | `string` | Nein | Nur `/export`: `answers` (Standard, CSV mit einer Zeile pro Antwort) oder `sessions` (JSON mit einem Datensatz pro Sitzung, für den teilnahmebasierten Report). Andere Werte: `400` |
| `includeEmpty` | `boolean` | Nein | Nur `/export`: `true` nimmt Sessions ohne Antworten auf (z. B. vor der ersten Frage aufgelegt oder im Web leer abgeschickt). `layout=answers`: eine Zeile mit leerem `QuestionId`, `Type`, `value`, in `answeredAt` steht der Start der Session; `layout=sessions`: ein Datensatz mit `answers: {}`. Standard: solche Sessions entfallen (andere Werte als `true` gelten als aus) |
| `cursor` | `string` | Nein | Fortsetzungs-Cursor aus dem vorherigen Teilabruf |

Der Cursor ist an Mandant und Umfrage gebunden; ein fremder oder manipulierter Cursor führt zu `400`.

#### `/export` – Response (200 OK)
- `Content-Type: text/csv; charset=utf-8`, Trennzeichen `;`, Zeilenende `\r\n`, Kopfzeile nur im ersten Teilabruf (ohne `cursor`).
- Response-Header: `x-sessions` und `x-rows` (Zähler dieses Teilabrufs), `x-next-cursor` (nur vorhanden, wenn weitere Daten folgen). `x-sessions` zählt alle gelesenen Sessions, auch solche ohne Antworten, die ohne `includeEmpty` keine Zeile ergeben.
- Kein BOM vom Server: das Frontend ergänzt `\uFEFF` beim Zusammensetzen der Datei.

#### `/export?layout=sessions` – Response (200 OK)
`Content-Type: application/json`, gleiche Response-Header wie oben (`x-rows` = Anzahl Datensätze). Die Zellen sind bereits CSV-formatiert (Quoting, Formel-Schutz), die Spaltenköpfe der Fragen (`(type)name`) und die Datei bildet das Frontend nach dem letzten Teilabruf. `answers` ist nach dem technischen Fragenamen geschlüsselt, `types` enthält den Fragetyp nur für Antworten mit bekanntem Typ (gespeichertes `unknown` fehlt):
```json
{
  "sessions": [
    {
      "cells": ["conv-1", "kunde_1234", "3", "2026-01-01T10:00:00.000Z", "completed", "flow"],
      "answers": { "nps_ce9b05b7": "9", "warum_545345ab": "\"gut; danke\"" },
      "types": { "nps_ce9b05b7": "nps", "warum_545345ab": "comment" }
    }
  ]
}
```
`cells` folgt der Reihenfolge `responseId`, `Survey Name`, `Survey-Version`, `startedAt`, `status`, `Channel`.

#### `/export/summary` – Response (200 OK)
```json
{
  "sessions": 1200,
  "statusCounts": { "completed": 1000, "partial": 120, "timed_out": 80 },
  "versions": { "2": 300, "3": 900 },
  "nextCursor": null
}
```
Die Werte sind Teil-Aggregate und müssen über alle Teilabrufe addiert werden.

### 4.6 DELETE `/survey-responses` und GET `/survey-responses/delete-status`
Löscht alle Ergebnisse einer **gelöschten** Umfrage aus `SurveyResponsesTable` und `SurveyAggregatesTable` sowie die benutzten Einmal-Einladungen aus `InvitationTokens` (GSI `byTenantSurvey`, Lambda `survey_responses_delete`). Das Löschen läuft **asynchron** über eine SQS-Queue; der Aufruf liefert sofort `202 Accepted`. Das Frontend ruft den Endpunkt automatisch auf, nachdem eine Umfrage aus der Data Table entfernt wurde.

#### DELETE – Query Parameters
| Parameter | Typ | Pflicht | Beschreibung |
| :--- | :--- | :--- | :--- |
| `surveyId` | `string` (UUID) | **Ja** | ID der gelöschten Umfrage |
| `datatableId` | `string` | **Ja** | Data Table, in der die Umfrage gespeichert war (wird zusätzlich zu den beim Onboarding hinterlegten `allowedDataTableIds` geprüft) |

#### Response
| Status | Bedeutung |
| :--- | :--- |
| `202` | Job angelegt (`{ "status": "queued" }`) oder läuft bereits (`{ "status": "already_running" }`). Der Aufruf ist idempotent. |
| `400` | `surveyId` keine UUID oder `datatableId` fehlt. |
| `409` | Die Umfrage existiert noch (Zeile `survey_<id>` vorhanden oder in `survey_list` gelistet). Es wird nichts gelöscht. |
| `502` | Nicht zweifelsfrei prüfbar (z. B. kein Zugriff auf die Data Table, Genesys-Fehler). Es wird nichts gelöscht. |

#### GET `/survey-responses/delete-status?surveyId=...`
Liefert den Job: `status` (`queued`, `running`, `done`, `aborted`, `failed`), `requestedAt`, `updatedAt`, `deletedResponses`, `deletedAggregates`, `deletedTokens` (benutzte Einmal-Einladungen des Web-Kanals), `skipped`, `message`. `404`, wenn kein Job existiert.

#### Ablauf und Sicherheitsregeln (Ergebnisse existierender Umfragen werden nie gelöscht)
1. `surveyId` muss eine UUID sein; der Mandant stammt ausschließlich aus dem Token.
2. **Prüfung bei der Anfrage** (mit dem Genesys-Token des Aufrufers): in jeder geprüften Data Table muss `survey_<id>` mit `404` antworten und `survey_list` darf die ID nicht enthalten. Fehlt `survey_list` (in der Tabelle wurde noch nie eine Umfrage gespeichert), muss die Tabelle selbst lesbar sein (`GET /api/v2/flows/datatables/{id}` → `200`). Jedes andere Ergebnis bricht ab.
3. Der Job (Tabelle `SurveyDeletionJobsTable`, Schlüssel `tenantId` + `surveyId`) wird angelegt und mit **15 Minuten Verzögerung** in die Queue gestellt, damit laufende Gespräche ihre Umfrage noch beenden können.
4. **Erneute Prüfung im Worker** mit den Backend-Credentials des Mandanten unmittelbar vor dem Löschen. Existiert die Umfrage dann doch, wird der Job `aborted`. Ist die Data Table für die Backend-Rolle nicht lesbar, wird nach 3 Versuchen `failed`; gelöscht wird in beiden Fällen nichts.
5. Gelöscht wird pro Item mit Bedingung (`tenantId` und `surveyId` müssen passen). Items, bei denen `surveyId` inzwischen auf eine andere Umfrage zeigt (gleiche Conversation, zweite Umfrage), werden übersprungen (`skipped`).
6. Der Worker läuft in Seiten à 100 Items, setzt bei knapper Laufzeit in einer neuen Nachricht fort und beendet den Job erst nach einem Durchlauf ohne Löschungen (`done`). Nach 3 Fehlversuchen landet die Nachricht in der Dead-Letter-Queue.
7. **Tombstone:** Solange der Job `queued`, `running` oder `done` ist, beantwortet `POST /survey-responses` Antworten zu dieser Umfrage mit `200` und `{ "ignored": true }`, ohne zu speichern. Der Web-Kanal meldet die Umfrage dann als nicht verfügbar (`unavailable`), `POST /invitations` lehnt mit `409` ab. Bei `aborted`/`failed` wird nicht gesperrt.
8. **Aufbewahrung:** Jobs mit Status `done` erhalten das Attribut `expiresAt` (Unix-Sekunden, 7 Tage nach Abschluss) und werden per DynamoDB-TTL entfernt (TTL löscht verzögert, meist innerhalb von 48 h nach Ablauf). Danach liefert `delete-status` `404` und der Tombstone entfällt. `aborted`/`failed`-Jobs bleiben zur Analyse erhalten.

---

## 5. Fehlerbehandlung (HTTP Status Codes)

Alle Fehler werden als einheitliches JSON-Objekt mit dem Feld `message` zurückgegeben:

```json
{
  "message": "Beschreibung des Fehlers"
}
```

| HTTP Status | Ursache / Bedeutung |
| :--- | :--- |
| **`400 Bad Request`** | Fehlende Pflichtfelder (`conversationId`, `surveyId`), ungültiges JSON, `value` ohne `questionName`, ungültiger `cursor` bei `/survey-responses/raw` bzw. ungültige oder fehlende `from`/`to`/`cursor` bei den Export-Endpunkten. |
| **`401 Unauthorized`** | Fehlendes oder ungültiges Token (Genesys oder Cognito) bzw. Mandant nicht freigeschaltet. |
| **`409 Conflict`** | Nur `DELETE /survey-responses`: Die Umfrage existiert noch, die Ergebnisse werden nicht gelöscht. |
| **`502 Bad Gateway`** | Nur `DELETE /survey-responses`: Die Nichtexistenz der Umfrage konnte nicht zweifelsfrei geprüft werden. |
| **`404 Not Found`** | Session mit angegebener `conversationId` existiert nicht, oder falsche Route/Methode (Antwort enthält dann zusätzlich `method` und `path`). |
| **`500 Internal Server Error`** | Unerwarteter Serverfehler oder fehlende Tabellenkonfiguration in Lambda Environment. |

> Ein `OPTIONS`-Preflight-Request wird immer mit `204 No Content` (leerer Body) beantwortet.

---

## 6. Genesys Data Action

Beim Setup (`SetupOrchestrator.ts`, Template `src/templates/genesys/dataActionStructure_survey_responses.json`) wird eine Data Action **`<projectTag>_submit_survey_response`** (Kategorie `survey`) angelegt, über die der Architect Call Flow Antworten an `POST /survey-responses` schickt. Die Authentifizierung läuft über die Data-Action-Integration mit den Cognito-M2M-Credentials aus dem Onboarding (Client-Credentials-Flow), nicht über den Genesys-Bearer-Pfad.

### Input-Contract (flach, Architect-freundlich)
| Feld | Typ | Pflicht | Hinweis |
| :--- | :--- | :--- | :--- |
| `conversationId` | `string` | **Ja** | |
| `surveyId` | `string` | **Ja** | |
| `surveyName` | `string` | Nein | |
| `surveyVersion` | `integer` | Nein | |
| `questionName` | `string` | Nein | |
| `questionType` | `string` | Nein | `rating` \| `nps` \| `choice` \| `yes_no` \| `comment` |
| `value` | `string` | Nein | **immer als String** an die Data Action übergeben, siehe Typumwandlung unten |
| `isCompleted` | `boolean` | Nein | |

> Architect kann pro Aufruf nur einen Variablentyp pro Input binden. Damit ein einziger Contract für alle Fragetypen reicht, erwartet die Data Action `value` immer als String (Flow wandelt Zahl/Boolean vorher mit `ToString(...)` um); das Request-Template wandelt den String anhand von `questionType` wieder in den von der API erwarteten JSON-Typ um:
> - `rating`, `nps`, `yes_no` → roher JSON-Wert (Zahl bzw. `true`/`false`), unverändert übernommen.
> - alles andere (`choice`, `comment`, kein `questionType`) → JSON-String.

Optionale Felder werden nur ins Request-JSON übernommen, wenn sie im Flow gesetzt sind (leerer String/`false`/kein Wert ⇒ Feld entfällt, wie bei einem direkten API-Aufruf ohne das Feld – siehe Hinweis in Abschnitt 4.1). Ein reiner Abschluss-Aufruf ohne Antwort funktioniert also mit `conversationId`, `surveyId` und `isCompleted: true`.

### Output-Contract
| Feld | Typ | Quelle |
| :--- | :--- | :--- |
| `message` | `string` | `$.message` |
| `status` | `string` | `$.session.status` |
| `responseId` | `string` | `$.session.responseId` |

---

## 7. Automatisches Cleanup (Timeout von Abbrüchen)

- **Lambda:** `survey_cleanup`
- **Auslöser:** Amazon EventBridge Rule mit festem Intervall alle 15 Minuten (rate-basiert, nicht an feste Uhrzeiten wie `:00`/`:15`/`:30`/`:45` gebunden, sondern relativ zum Deployment-Zeitpunkt der Regel)
- **Ablauf:**
  1. Sucht per GSI `byStatus` alle Einträge mit `status = 'partial'` und `updatedAt` älter als der Timeout (Query direkt mit Cutoff-Zeitstempel, in Seiten à max. 100 Einträgen).
  2. Aktualisiert pro gefundenem Eintrag den Status auf `timed_out` und setzt `timedOutAt = now` (nur, falls der Eintrag zwischenzeitlich nicht bereits verändert wurde).
  3. Sessions ohne Antworten (nur Start der Umfrage gemeldet) werden genauso behandelt.
  4. Pro Lauf werden maximal ca. 500 Einträge geprüft; verbleibende Einträge werden beim nächsten Lauf (15 Minuten später) weiterverarbeitet.
- Der Timeout ist über die Umgebungsvariable `TIMEOUT_MINUTES` konfigurierbar und steht aktuell auf **30 Minuten**.
- Dadurch fließen abgebrochene Sessions nicht dauerhaft als aktive Sessions durchs System und können im Reporting separat gefiltert werden.

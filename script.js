"use strict";

const CONFIG = Object.freeze({
    apiBaseUrl: "https://api.github.com",
    apiVersion: "2022-11-28",
    pageSize: 100,
    noProblemText: "問題なし",
    requiredInputColumns: [
        "Timestamp",
        "Name",
        "Cohort",
        "URL"
    ],
    outputColumns: [
        "Timestamp",
        "Name",
        "Cohort",
        "GitHub ID",
        "URL"
    ],
    /*
    * assessment系のスペル揺れを判定します。
    *
    * (^|[^a-z])
    *   先頭、または英字以外の区切り文字
    *
    * as{1,2}
    *   sが1〜2個
    *
    * es{1,2}
    *   eの後にsが1〜2個
    *
    * e?
    *   eが0〜1個
    *
    * ment
    *   ment
    *
    * [^/]*\.js$
    *   その後のファイル名と.js
    *
    * i
    *   大文字・小文字を区別しない
    *
    * 例:
    * assessment.js
    * assessement.js
    * assesment.js
    * asesment.js
    * asesement.js
    * assesement.js
    * my-assessement.js
    * final_asesment.js
    */
    assessmentFilePattern:
        /(^|[^a-z])as{1,2}es{1,2}e?ment[^/]*\.js$/i
});
const elements = {
    csvFile: document.getElementById("csvFile"),
    githubToken: document.getElementById("githubToken"),
    startButton: document.getElementById("startButton"),
    downloadButton: document.getElementById("downloadButton"),
    summary: document.getElementById("summary"),
    log: document.getElementById("log")
};
const state = {
    outputRows: [],
    outputCsv: ""
};
class RateLimitError extends Error {
    constructor(message) {
        super(message);
        this.name = "RateLimitError";
    }
}
class CsvFormatError extends Error {
    constructor(message) {
        super(message);
        this.name = "CsvFormatError";
    }
}
elements.startButton.addEventListener(
    "click",
    startCheck
);
elements.downloadButton.addEventListener(
    "click",
    downloadResultCsv
);
function writeLog(message) {
    const time = new Date().toLocaleTimeString("ja-JP");
    elements.log.textContent += `[${time}] ${message}\n`;
    elements.log.scrollTop = elements.log.scrollHeight;
}
function clearScreen() {
    elements.log.textContent = "";
    elements.summary.textContent = "";
    elements.summary.innerHTML = "";
    elements.summary.hidden = true;
    elements.summary.classList.remove("error");
}
function showSummary(html, isError = false) {
    elements.summary.innerHTML = html;
    elements.summary.hidden = false;
    elements.summary.classList.toggle("error", isError);
}
function resetResult() {
    state.outputRows = [];
    state.outputCsv = "";
}
/*
    * CSV読み込み
    */
async function readCsvFile(file) {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const encoding = detectEncoding(bytes);
    writeLog(`CSVを ${encoding} として読み込みます。`);
    return new TextDecoder(encoding).decode(bytes);
}
function detectEncoding(bytes) {
    if (
        bytes.length >= 2 &&
        bytes[0] === 0xff &&
        bytes[1] === 0xfe
    ) {
        return "utf-16le";
    }
    if (
        bytes.length >= 2 &&
        bytes[0] === 0xfe &&
        bytes[1] === 0xff
    ) {
        return "utf-16be";
    }
    if (
        bytes.length >= 3 &&
        bytes[0] === 0xef &&
        bytes[1] === 0xbb &&
        bytes[2] === 0xbf
    ) {
        return "utf-8";
    }
    const utf8Text = new TextDecoder("utf-8")
        .decode(bytes);
    const replacementCount =
        (utf8Text.match(/\uFFFD/g) || []).length;
    return replacementCount > 0
        ? "shift_jis"
        : "utf-8";
}
/*
    * CSV解析
    */
function parseCsv(text) {
    const normalizedText = String(text || "")
        .replace(/^\uFEFF/, "")
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "\n");
    const rows = [];
    let row = [];
    let cell = "";
    let inQuotes = false;
    for (
        let index = 0;
        index < normalizedText.length;
        index++
    ) {
        const character = normalizedText[index];
        if (inQuotes) {
            if (character === '"') {
                if (normalizedText[index + 1] === '"') {
                    cell += '"';
                    index++;
                } else {
                    inQuotes = false;
                }
            } else {
                cell += character;
            }
            continue;
        }
        if (character === '"') {
            inQuotes = true;
        } else if (character === ",") {
            row.push(cell);
            cell = "";
        } else if (character === "\n") {
            row.push(cell);
            if (
                row.some(value => {
                    return String(value).trim() !== "";
                })
            ) {
                rows.push(row);
            }
            row = [];
            cell = "";
        } else {
            cell += character;
        }
    }
    if (inQuotes) {
        throw new CsvFormatError(
            "CSVのダブルクォートが閉じられていません。"
        );
    }
    if (cell !== "" || row.length > 0) {
        row.push(cell);
        if (
            row.some(value => {
                return String(value).trim() !== "";
            })
        ) {
            rows.push(row);
        }
    }
    return rows;
}
function normalizeHeader(value) {
    return String(value ?? "")
        .replace(/^\uFEFF/, "")
        .trim();
}
function convertRowsToObjects(rows) {
    if (rows.length === 0) {
        throw new CsvFormatError(
            "CSVにデータがありません。"
        );
    }
    const headers = rows[0].map(normalizeHeader);
    const missingColumns =
        CONFIG.requiredInputColumns.filter(column => {
            return !headers.includes(column);
        });
    if (missingColumns.length > 0) {
        throw new CsvFormatError(
            `必須列がありません: ${missingColumns.join(", ")}`
        );
    }
    return rows.slice(1).map((values, index) => {
        const result = {
            __rowNumber: index + 2
        };
        headers.forEach((header, columnIndex) => {
            result[header] = values[columnIndex] ?? "";
        });
        return result;
    });
}
/*
    * URLの最初のパス要素をGitHub IDとして取得
    */
function extractGithubId(value) {
    const rawUrl = String(value ?? "").trim();
    if (!rawUrl) {
        throw new Error("URLが空欄です");
    }
    let url;
    try {
        url = new URL(rawUrl);
    } catch {
        throw new Error("URL形式エラー");
    }
    if (
        url.protocol !== "https:" ||
        url.hostname.toLowerCase() !== "gist.github.com"
    ) {
        throw new Error(
            "GitHub Gist URLではありません"
        );
    }
    const pathParts = url.pathname
        .split("/")
        .map(part => part.trim())
        .filter(Boolean);
    if (pathParts.length === 0) {
        throw new Error(
            "GitHub IDを取得できません"
        );
    }
    let githubId;
    try {
        githubId = decodeURIComponent(pathParts[0]);
    } catch {
        throw new Error(
            "GitHub IDを取得できません"
        );
    }
    if (!/^[A-Za-z0-9-]+$/.test(githubId)) {
        throw new Error(
            "GitHub IDの形式が不正です"
        );
    }
    /*
    * キャッシュ上は大文字・小文字を区別しません。
    */
    return githubId.toLowerCase();
}
/*
    * assessment系のJavaScriptファイルか判定
    */
function isAssessmentJavaScriptFile(fileName) {
    return CONFIG.assessmentFilePattern.test(
        String(fileName)
    );
}
function hasAssessmentJavaScript(gist) {
    const fileNames = Object.keys(gist.files || {});
    return fileNames.some(
        isAssessmentJavaScriptFile
    );
}
/*
    * GitHub API
    */
function createApiHeaders(token) {
    const headers = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": CONFIG.apiVersion
    };
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }
    return headers;
}
function getRateLimitResetText(response) {
    const resetValue =
        response.headers.get("X-RateLimit-Reset");
    if (!resetValue) {
        return "";
    }
    const resetDate = new Date(
        Number(resetValue) * 1000
    );
    if (Number.isNaN(resetDate.getTime())) {
        return "";
    }
    return `（リセット予定: ${resetDate.toLocaleString("ja-JP")
        }）`;
}
async function fetchGithubJson(url, token) {
    let response;
    try {
        response = await fetch(url, {
            method: "GET",
            headers: createApiHeaders(token)
        });
    } catch {
        throw new Error("Gist API通信エラー");
    }
    const remaining =
        response.headers.get("X-RateLimit-Remaining");
    const resetText =
        getRateLimitResetText(response);
    /*
    * API利用制限に達した場合は即時終了
    */
    const isRateLimited =
        response.status === 429 ||
        (
            response.status === 403 &&
            remaining === "0"
        );
    if (isRateLimited) {
        throw new RateLimitError(
            "GitHub APIの利用制限に達したため、" +
            "処理を終了しました" +
            resetText
        );
    }
    if (response.status === 401) {
        throw new Error(
            "GitHubアクセストークンが無効です"
        );
    }
    if (response.status === 403) {
        throw new Error(
            "GitHub APIへのアクセスが拒否されました"
        );
    }
    if (response.status === 404) {
        throw new Error(
            "GitHubユーザーが見つかりません"
        );
    }
    if (!response.ok) {
        throw new Error(
            `Gist APIエラー（HTTP ${response.status}）`
        );
    }
    return response.json();
}
/*
    * 指定GitHub IDの公開Gistをページング検索
    */
async function findAssessmentJavaScript(
    githubId,
    token
) {
    for (let page = 1; ; page++) {
        const apiUrl =
            `${CONFIG.apiBaseUrl}/users/` +
            `${encodeURIComponent(githubId)}/gists` +
            `?page=${page}` +
            `&per_page=${CONFIG.pageSize}`;
        const gists = await fetchGithubJson(
            apiUrl,
            token
        );
        if (
            gists.some(hasAssessmentJavaScript)
        ) {
            return true;
        }
        if (gists.length < CONFIG.pageSize) {
            return false;
        }
    }
}
/*
    * 1受講生分の処理
    */
async function processStudent(
    githubId,
    token,
    githubIdCache
) {
    let matched;
    if (githubIdCache.has(githubId)) {
        matched = githubIdCache.get(githubId);
        writeLog(
            `${githubId}: キャッシュを使用します。`
        );
    } else {
        matched = await findAssessmentJavaScript(
            githubId,
            token
        );
        githubIdCache.set(githubId, matched);
    }
    if (matched) {
        writeLog(
            `${githubId}: 対象ファイルを発見しました。`
        );
        return `https://gist.github.com/${githubId}/`;
    }
    writeLog(
        `${githubId}: 該当するファイルはありません。`
    );
    return CONFIG.noProblemText;
}
/*
    * CSV出力
    */
function escapeCsvCell(value) {
    const text = String(value ?? "");
    if (/[",\r\n]/.test(text)) {
        return `"${text.replace(/"/g, '""')}"`;
    }
    return text;
}
function createCsv(rows) {
    return rows
        .map(row => {
            return row.map(escapeCsvCell).join(",");
        })
        .join("\r\n");
}
function createResultRow(
    inputRow,
    githubId,
    result
) {
    return [
        inputRow.Timestamp,
        inputRow.Name,
        inputRow.Cohort,
        githubId,
        result
    ];
}
/*
    * メイン処理
    */
async function startCheck() {
    clearScreen();
    resetResult();
    elements.startButton.disabled = true;
    elements.downloadButton.disabled = true;
    try {
        const file = elements.csvFile.files[0];
        if (!file) {
            throw new Error(
                "入力CSVを選択してください。"
            );
        }
        const csvText = await readCsvFile(file);
        const rows = parseCsv(csvText);
        const students = convertRowsToObjects(rows);
        const token =
            elements.githubToken.value.trim();
        /*
            * 同一GitHub IDは1回だけAPI検索
            */
        const githubIdCache = new Map();
        let matchedCount = 0;
        let noProblemCount = 0;
        let errorCount = 0;
        writeLog(
            `${students.length}件の処理を開始します。`
        );
        for (
            let index = 0;
            index < students.length;
            index++
        ) {
            const student = students[index];
            const displayName =
                student.Name ||
                `CSV ${student.__rowNumber}行目`;
            writeLog(
                `${index + 1}/${students.length}件目: ` +
                `${displayName}`
            );
            let githubId = "";
            let result;
            try {
                githubId = extractGithubId(student.URL);
                result = await processStudent(
                    githubId,
                    token,
                    githubIdCache
                );
                if (result === CONFIG.noProblemText) {
                    noProblemCount++;
                } else {
                    matchedCount++;
                }
            } catch (error) {
                /*
                    * API利用制限時は、その場で全体処理を終了
                    */
                if (error instanceof RateLimitError) {
                    throw error;
                }
                result =
                    error.message || "不明なエラー";
                errorCount++;
                writeLog(`エラー: ${result}`);
            }
            state.outputRows.push(
                createResultRow(
                    student,
                    githubId,
                    result
                )
            );
        }
        const allRows = [
            CONFIG.outputColumns,
            ...state.outputRows
        ];
        state.outputCsv = createCsv(allRows);
        showSummary(`
        <strong>処理完了</strong><br>
        全件数: ${students.length}件<br>
        対象ファイルあり: ${matchedCount}件<br>
        問題なし: ${noProblemCount}件<br>
        エラー: ${errorCount}件
    `);
        elements.downloadButton.disabled = false;
        writeLog("処理が完了しました。");
    } catch (error) {
        handleFatalError(error);
    } finally {
        elements.startButton.disabled = false;
    }
}
/*
    * 致命的エラー処理
    */
function handleFatalError(error) {
    resetResult();
    if (error instanceof RateLimitError) {
        showSummary(
            `<strong>処理を終了しました</strong><br>
        ${escapeHtml(error.message)}<br>
        途中結果は破棄され、
        CSVはダウンロードできません。`,
            true
        );
        writeLog(error.message);
        writeLog(
            "途中結果を破棄し、処理を終了しました。"
        );
        return;
    }
    writeLog(
        `処理を中止しました: ${error.message}`
    );
    alert(error.message);
}
/*
    * 結果CSVダウンロード
    */
function downloadResultCsv() {
    if (!state.outputCsv) {
        alert(
            "ダウンロードできる結果がありません。"
        );
        return;
    }
    const blob = new Blob(
        ["\uFEFF" + state.outputCsv],
        {
            type: "text/csv;charset=utf-8"
        }
    );
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    const now = new Date();
    const timestamp =
        `${now.getFullYear()}` +
        `${String(now.getMonth() + 1).padStart(2, "0")}` +
        `${String(now.getDate()).padStart(2, "0")}_` +
        `${String(now.getHours()).padStart(2, "0")}` +
        `${String(now.getMinutes()).padStart(2, "0")}`;
    anchor.href = url;
    anchor.download =
        `gist_assessment_result_${timestamp}.csv`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
}
function escapeHtml(value) {
    return String(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
}

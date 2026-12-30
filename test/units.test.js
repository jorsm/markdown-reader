const test = require("node:test");
const assert = require("node:assert/strict");
const { MAX_BLOCK_CHARS, renderDocument, splitSentences, speakCode } = require("../out/text/units.js");

/** Sentence-boundary tests read one sentence per unit: a block limit of one character keeps every sentence apart. */
const SENTENCES = 1;

const DOC = `---
id: "0001"
title: Secret frontmatter
---

# Goal

Every change is checkable. It uses \`src/utils/retry.ts\` here. See e.g. the table.

| Field | Meaning |
| --- | --- |
| \`id\` | Four digits |

\`\`\`sh
npm run check
\`\`\`
`;

test("frontmatter is neither shown nor read, and line numbers still point at the source", () => {
    const { html, units } = renderDocument(DOC, "en");
    assert.ok(!html.includes("Secret frontmatter"));
    assert.ok(!units.some((u) => u.spoken.includes("Secret")));
    const heading = units.find((u) => u.kind === "heading");
    assert.equal(DOC.split("\n")[heading.line], "# Goal");
});

test("locale sentence boundaries retain common abbreviations", () => {
    const parts = splitSentences("It works, e.g. Here too. Done!").map((p) => p.text);
    assert.deepEqual(parts, [
        "It works, e.g. Here too.",
        "Done!",
    ]);
});

test("code spans with punctuation and multiple backticks stay in one sentence", () => {
    const { html, units } = renderDocument("Use ``a.b. Next `value` `` now. Then continue.", "en", SENTENCES);
    assert.deepEqual(
        units.map((unit) => unit.spoken),
        [
            "Use a dot b dot Next value now.",
            "Then continue.",
        ],
    );
    assert.ok(html.includes("<code>a.b. Next `value` </code>"));
});

test("formatting and links that span sentences render as balanced markup and speak only labels", () => {
    const { html, units } = renderDocument("**Read this first. Then [read *this. And this*](https://example.org/a.b).** Finish.", "en", SENTENCES);
    assert.deepEqual(
        units.map((unit) => unit.spoken),
        [
            "Read this first.",
            "Then read this.",
            "And this.",
            "Finish.",
        ],
    );
    const spans = [...html.matchAll(/<span class="u"[^>]*>(.*?)<\/span>/gs)].map((match) => match[1]);
    assert.equal(spans[0], "<strong>Read this first.</strong>");
    assert.equal(spans[1], '<strong>Then <a href="https://example.org/a.b">read <em>this.</em></a></strong>');
    assert.equal(spans[2], '<strong><a href="https://example.org/a.b"><em>And this</em></a>.</strong>');
});

test("reference links stay resolved in sentences, headings and table cells without speaking their URL", () => {
    const { html, units } = renderDocument('# [Heading][ref]\n\n[First sentence. Second sentence.][ref]\n\n| Label |\n| --- |\n| [Table label][ref] |\n\n[ref]: https://example.org/private.target "Reference title"\n', "en", SENTENCES);
    assert.deepEqual(
        units.map((unit) => unit.spoken),
        [
            "Heading",
            "First sentence.",
            "Second sentence.",
            "Label",
            "Table label",
        ],
    );
    assert.ok(html.includes('href="https://example.org/private.target" title="Reference title"'));
    assert.ok(!units.some((unit) => /https|private.target|\[ref\]/.test(unit.spoken)));
});

test("sentence wrappers retain images, escaped markup, hard breaks and source lines", () => {
    const source = "![before](before.png) **First.\nSecond.**  \nThird &amp; \\*literal\\*. ![after](after.png)";
    const { html, units } = renderDocument(source, "en", SENTENCES);
    assert.deepEqual(
        units.map((unit) => unit.spoken),
        [
            "First.",
            "Second.",
            "Third & *literal*.",
        ],
    );
    assert.deepEqual(
        units.map((unit) => unit.line),
        [
            0,
            1,
            2,
        ],
    );
    assert.ok(html.includes('src="before.png"'));
    assert.ok(html.includes('src="after.png"'));
    assert.ok(html.includes("<br>"));
    assert.ok(html.includes("&amp; *literal*"));
});

test("sentence boundaries work with punctuation that has no following space", () => {
    assert.deepEqual(
        renderDocument("一つ目です。二つ目です！", "ja", SENTENCES).units.map((unit) => unit.spoken),
        [
            "一つ目です。",
            "二つ目です！",
        ],
    );
});

test("source jumps account for newlines hidden inside code spans and link destinations", () => {
    for (const source of [
        "Before `code\nwith newline`.\nNext sentence.",
        "[Before](\nhttps://example.org).\nNext sentence.",
    ]) {
        const { units } = renderDocument(source, "en", SENTENCES);
        const next = units.find((unit) => unit.spoken === "Next sentence.");
        assert.equal(next.line, 2);
        assert.equal(source.split("\n")[next.line], next.spoken);
    }
});

test("table rows are read cell by cell, code blocks are not read", () => {
    const { units } = renderDocument(DOC, "en");
    assert.deepEqual(
        units.filter((u) => u.kind === "row").map((u) => u.spoken),
        [
            "Field, Meaning",
            "id, Four digits",
        ],
    );
    assert.ok(!units.some((u) => u.spoken.includes("npm run check")));
});

test("inline code is spoken with the symbol words of the chosen language", () => {
    assert.equal(speakCode("src/utils/retry.ts", "en"), "src slash utils slash retry dot ts");
    assert.equal(speakCode("vertexAiChat.projectId", "it"), "vertex Ai Chat punto project Id");
    assert.equal(speakCode("B11", "en"), "B 11");
});

test("snake_case and kebab-case inline code is spoken as separate words without naming the separator, keeping its displayed spelling", () => {
    const cases = [
        {
            identifier: "billings_consumption_daily_usage",
            spoken: "billings consumption daily usage",
            edge: [
                "__billings___consumption_dailyUsage__",
                "billings consumption daily Usage",
            ],
        },
        {
            identifier: "markdown-reader-panel",
            spoken: "markdown reader panel",
            edge: [
                "--no-verify",
                "no verify",
            ],
        },
    ];
    for (const { identifier, spoken, edge } of cases) {
        for (const language of [
            "it",
            "it-IT",
            "en",
            "en-US",
            "fr",
        ]) {
            const { html, units } = renderDocument(`# \`${identifier}\`\n\nRead \`${identifier}\`.\n\n| Name |\n| --- |\n| \`${identifier}\` |`, language);
            assert.deepEqual(
                units.map((unit) => unit.spoken),
                [
                    spoken,
                    `Read ${spoken}.`,
                    "Name",
                    spoken,
                ],
            );
            assert.ok(html.includes(`<code>${identifier}</code>`));
            assert.equal(speakCode(edge[0], language), edge[1]);
        }
    }
});

test("minus signs, ranges and hyphen operators in inline code still say their hyphen, so values are not misheard", () => {
    assert.equal(speakCode("-1", "it"), "trattino 1");
    assert.equal(speakCode("1-10", "en"), "1 dash 10");
    assert.equal(speakCode("a - b", "en"), "a dash b");
    assert.equal(speakCode("i--", "en"), "i dash dash");
    assert.equal(speakCode("e-5", "en"), "e dash 5");
    assert.equal(speakCode("2026-11-06", "en"), "2026 dash 11 dash 06");
});

test("editing one sentence leaves the ids of the others unchanged, so their audio stays cached", () => {
    const before = renderDocument(DOC, "en").units.map((u) => u.id);
    const after = renderDocument(DOC.replace("Every change is checkable.", "Every change is reviewed."), "en").units.map((u) => u.id);
    const changed = before.filter((id) => !after.includes(id));
    assert.equal(changed.length, 1);
});

test("a paragraph and a list item are one unit and one span each, so the engine reads the whole thought in one request", () => {
    const { html, units } = renderDocument("Cosa risponde l'agente. Quale foglio vale lo decide l'amministrazione. Qui si caricano tutti.\n\n- First item. Still the first item.\n- Second item.\n", "it");
    assert.deepEqual(
        units.map((unit) => [
            unit.kind,
            unit.spoken,
        ]),
        [
            [
                "block",
                "Cosa risponde l'agente. Quale foglio vale lo decide l'amministrazione. Qui si caricano tutti.",
            ],
            [
                "block",
                "First item. Still the first item.",
            ],
            [
                "block",
                "Second item.",
            ],
        ],
    );
    assert.equal(html.match(/class="u"/g).length, 3);
});

test("a paragraph longer than the block limit is split only between sentences, each part within the limit", () => {
    const sentence = (n) => `Sentence ${n} ${"word ".repeat(40).trim()}.`;
    const text = Array.from({ length: 12 }, (_, i) => sentence(i + 1)).join(" ");
    assert.ok(text.length > 2.5 * MAX_BLOCK_CHARS);
    const { units } = renderDocument(text, "en");
    // Four of these sentences fit in the limit, five do not: 12 sentences make three parts.
    assert.equal(units.length, 3);
    for (const unit of units) {
        assert.ok(unit.spoken.length <= MAX_BLOCK_CHARS, `a part of ${unit.spoken.length} characters is over the limit`);
        assert.match(unit.spoken, /^Sentence \d+ .*\.$/, "a part starts or ends inside a sentence");
    }
    assert.equal(units.map((unit) => unit.spoken).join(" "), text);
});

test("a sentence longer than the block limit stays whole rather than being cut", () => {
    // Capitalized: the sentence segmenter does not break before a lowercase word.
    const long = `Long ${"word ".repeat(300).trim()}.`;
    const { units } = renderDocument(`Short one. ${long} Short two.`, "en");
    assert.deepEqual(
        units.map((unit) => unit.spoken),
        [
            "Short one.",
            long,
            "Short two.",
        ],
    );
});

test("Markdown with no spoken words creates no units that could send empty text to synthesis", () => {
    for (const source of [
        "",
        " \n\n\t",
        "#\n",
        "![](image.png)",
        "[](https://example.org)",
        "`()`",
        "`_`",
        "`___`",
    ]) {
        const { html, units } = renderDocument(source, "en");
        assert.deepEqual(units, [], `unexpected speech unit for ${JSON.stringify(source)}`);
        assert.ok(!html.includes('class="u"'), "content without spoken words must not get clickable speech controls");
    }
    const { units } = renderDocument("#\n\n![](image.png)\n\nAn actual sentence.\n\n[](https://example.org)", "en");
    assert.deepEqual(
        units.map((unit) => unit.spoken),
        ["An actual sentence."],
    );
});

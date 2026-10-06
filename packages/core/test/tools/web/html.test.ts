import { describe, expect, test } from "bun:test";
import { htmlToMarkdown } from "../../../src/tools/web/html";

/** L1 — §7.4: what a page looks like once it is markdown. Every case here came out wrong on a real page first. */

const page = (body: string, head = ""): string =>
  `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;

describe("htmlToMarkdown", () => {
  test("keeps the text and its structure", () => {
    const { markdown } = htmlToMarkdown(
      page("<h1>Guide</h1><p>Use <strong>care</strong> and <code>flags</code>.</p><ul><li>one</li><li>two</li></ul>"),
    );

    expect(markdown).toContain("# Guide");
    expect(markdown).toContain("Use **care** and `flags`.");
    expect(markdown).toMatch(/^-\s+one$/m);
    expect(markdown).toMatch(/^-\s+two$/m);
  });

  test("gives the document's title beside the text, not inside it", () => {
    const { title, markdown } = htmlToMarkdown(
      page("<p>Body</p>", "<title>Tools &amp; calls | Docs</title>"),
    );

    expect(title).toBe("Tools & calls | Docs");
    expect(markdown).toBe("Body");
  });

  /** An icon's title is not the page's: it used to win when the page had none. */
  test("a title inside an svg is not the page's title", () => {
    const { title } = htmlToMarkdown(page('<svg><title>Close icon</title><path d="M0 0"/></svg><p>Body</p>'));
    expect(title).toBeUndefined();
  });

  test("drops the page furniture", () => {
    const { markdown } = htmlToMarkdown(
      page(
        "<header>Logo</header><nav>Menu</nav><aside>Related</aside><main><p>Content</p></main>" +
          "<footer>Legal</footer><script>track()</script><style>p{}</style><noscript>Enable JS</noscript>" +
          '<iframe src="x"></iframe><svg><text>Icon</text></svg>',
      ),
    );

    expect(markdown).toBe("Content");
  });

  test("a relative link becomes a full address", () => {
    const { markdown } = htmlToMarkdown(
      page('<p>See <a href="/docs/api">the API</a> and <a href="next">next</a>.</p>'),
      "https://docs.test/guide/intro",
    );

    expect(markdown).toContain("[the API](https://docs.test/docs/api)");
    expect(markdown).toContain("[next](https://docs.test/guide/next)");
  });

  test("a link that is not a web address is only its text", () => {
    const { markdown } = htmlToMarkdown(
      page('<p><a href="mailto:a@b.test">write</a> or <a href="javascript:void(0)">click</a></p>'),
      "https://docs.test/",
    );

    expect(markdown).toBe("write or click");
  });

  /** `## Title[#](#title)` and `## [Title](#title)` are what documentation sites emit. */
  test("a heading keeps its text and loses its own anchor", () => {
    const { markdown } = htmlToMarkdown(
      page(
        '<h2>Install<a href="#install">#</a></h2>' +
          '<h2><a href="#usage">Usage</a></h2>' +
          '<h2><a href="#opts"><div>​</div></a><span>Options</span></h2>',
      ),
    );

    expect(markdown).toBe("## Install\n\n## Usage\n\n## Options");
  });

  test("code in <pre><code> is fenced, with its language", () => {
    const { markdown } = htmlToMarkdown(
      page('<pre><code class="language-ts">const a_b = 1;\n# not a heading</code></pre>'),
    );

    expect(markdown).toBe("```ts\nconst a_b = 1;\n# not a heading\n```");
  });

  /**
   * GitHub, Wikipedia and Sphinx leave the <code> out. Their code used to come
   * back as prose: `say\_after`, and a shell comment drawn as a heading.
   */
  test("a bare <pre> is fenced too, and nothing in it is escaped", () => {
    const { markdown } = htmlToMarkdown(
      page('<div class="highlight"><pre><span>def say_after(delay):</span>\n    <span># wait</span>\n    return 1 * 2</pre></div>'),
    );

    expect(markdown).toBe("```\ndef say_after(delay):\n    # wait\n    return 1 * 2\n```");
  });

  test("code that contains a fence gets a longer one", () => {
    const { markdown } = htmlToMarkdown(page("<pre><code>```js\nx\n```</code></pre>"));
    expect(markdown).toBe("````\n```js\nx\n```\n````");
  });

  test("a table with a header row is drawn as a table", () => {
    const { markdown } = htmlToMarkdown(
      page(
        "<table><thead><tr><th>Option</th><th>Default</th></tr></thead>" +
          "<tbody><tr><td><code>hr</code></td><td>a | b</td></tr></tbody></table>",
      ),
    );

    expect(markdown).toBe("| Option | Default |\n| --- | --- |\n| `hr` | a \\| b |");
  });

  test("a first row of <th> counts as a header without <thead>", () => {
    const { markdown } = htmlToMarkdown(
      page("<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>"),
    );

    expect(markdown).toBe("| A | B |\n| --- | --- |\n| 1 | 2 |");
  });

  /** A page laid out in a grid would otherwise come back as one enormous row. */
  test("a table without a header row is layout, and stays plain text", () => {
    const { markdown } = htmlToMarkdown(
      page("<table><tr><td><p>Left column</p></td><td><p>Right column</p></td></tr></table>"),
    );

    expect(markdown).not.toContain("|");
    expect(markdown).toContain("Left column");
    expect(markdown).toContain("Right column");
  });

  /** A cell is one line and code is not: Wikipedia's syntax table lost every line break. */
  test("a table holding code blocks is not drawn as a table", () => {
    const { markdown } = htmlToMarkdown(
      page("<table><tr><th>Source</th></tr><tr><td><pre>line one\nline two</pre></td></tr></table>"),
    );

    expect(markdown).toContain("```\nline one\nline two\n```");
    expect(markdown).not.toContain("| ---");
  });

  test("images leave nothing behind", () => {
    const { markdown } = htmlToMarkdown(
      page('<p>Before <img src="/a.png" alt="diagram"> after</p><a href="/x"><img src="/b.png"></a>'),
      "https://docs.test/",
    );

    expect(markdown.replace(/\s+/g, " ")).toBe("Before after");
  });

  test("a page with nothing to read is an empty string", () => {
    expect(htmlToMarkdown(page('<div id="root"></div><script>render()</script>')).markdown).toBe("");
  });
});

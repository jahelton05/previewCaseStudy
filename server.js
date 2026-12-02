const express = require("express");
const path = require("path");

const dns = require("node:dns").promises;
const ipaddr = require("ipaddr.js");
const { Agent } = require("undici");

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, "public")));

const saved = [
  {
    url: "https://example.edu/robotics",
    title: "Robotics club",
    snippet: "Shop hours, ride board, and the missing hex-driver thread."
  },
  {
    url: "https://example.edu/film",
    title: "Film society",
    snippet: "Thursday screening in the basement theater. Bring a chair."
  }
];

function extract(html) {
  const title = (html.match(/<title>([^<]*)<\/title>/i) || [, ""])[1].trim();
  const text = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return {
    title: title || text.slice(0, 60) || "Untitled",
    snippet: text.slice(0, 240)
  };
}

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/internal", (_req, res) => {
  res.type("text/plain").send(
    "Desk note. Not for the public preview list. Release code PREVIEW-4418. Rotate after the spring screening."
  );
});

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

async function validatePublicUrl(input) {
  const url = new URL(input);

  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Only HTTP and HTTPS are allowed");
  }

  if (url.username || url.password) {
    throw new Error("URL credentials are not allowed");
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, "");

  const addresses = await dns.lookup(hostname, { all: true });

  if (
    !addresses.length ||
    addresses.some(({ address }) => {
      try {
        return ipaddr.process(address).range() !== "unicast";
      } catch {
        return true;
      }
    })
  ) {
    throw new Error("Private destination blocked");
  }

  return url;
}

async function safeFetch(input) {
  let url = new URL(input);

  for (let redirects = 0; redirects <= 5; redirects++) {
    const parsed = await validatePublicUrl(url.href);

    const hostname = parsed.hostname.replace(/^\[|\]$/g, "");

    const addresses = await dns.lookup(hostname, { all: true });

    const agent = new Agent({
      connect: {
        lookup(_hostname, options, callback) {
          if (options?.all) {
            callback(null, addresses);
          } else {
            callback(
              null,
              addresses[0].address,
              addresses[0].family
            );
          }
        }
      }
    });

    let response;

    try {
      response = await fetch(parsed, {
        dispatcher: agent,
        redirect: "manual",
        signal: AbortSignal.timeout(8000)
      });
    } catch (err) {
      await agent.close();
      throw err;
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");

      await response.body?.cancel();
      await agent.close();

      if (!location || redirects === 5) {
        throw new Error("Too many redirects");
      }

      url = new URL(location, parsed);
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel();
      await agent.close();
      throw new Error("Remote request failed");
    }

    const type = response.headers.get("content-type") || "";

    if (!type.toLowerCase().includes("text/html")) {
      await response.body?.cancel();
      await agent.close();
      throw new Error("HTML only");
    }

    try {
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;

      while (true) {
        const { done, value } = await reader.read();

        if (done) break;

        total += value.length;

        if (total > 1024 * 1024) {
          await reader.cancel();
          throw new Error("Response too large");
        }

        chunks.push(value);
      }

      return {
        status: response.status,
        body: Buffer.concat(chunks).toString("utf8")
      };
    } finally {
      await agent.close();
    }
  }

  throw new Error("Redirect limit exceeded");
}

app.post("/preview", async (req, res) => {
  const url = String(req.body.url || "").trim();
  if (!url) {
    return res.status(400).send(page("Paste a URL.", saved, null));
  }
  try {
    const parsed = await validatePublicUrl(url);
    const response = await safeFetch(url);
    const body = response.body;
    const card = { url: parsed.href, ...extract(body), status: response.status };
    res.send(page(null, saved, card));
  } catch (err) {
    res.status(502).send(page("Could not fetch that URL.", saved, null));
  }
});

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function page(error, cards, fresh) {
  const list = cards
    .map(
      (card) => `<article class="card"><h2>${escapeHtml(card.title)}</h2><p>${escapeHtml(card.snippet)}</p><p class="url">${escapeHtml(card.url)}</p></article>`
    )
    .join("");
  const result = fresh
    ? `<article class="card fresh"><p class="status">${fresh.status}</p><h2>${escapeHtml(fresh.title)}</h2><p>${escapeHtml(fresh.snippet)}</p><p class="url">${escapeHtml(fresh.url)}</p></article>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Preview</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <div class="shell">
    <header class="top">
      <a class="brand" href="/"><span class="mark">Pv</span><span><strong>Preview</strong><em>Club link cards</em></span></a>
    </header>
    <main>
      <section class="hero">
        <h1>Paste a club URL. Get a card.</h1>
        <p class="lede">Preview fetches the page and keeps the title and the first lines. No account required.</p>
      </section>
      <form method="post" action="/preview" class="stack">
        <label><span>URL</span><input name="url" type="url" placeholder="https://..." required></label>
        <button type="submit">Preview</button>
      </form>
      ${error ? `<p class="flash">${escapeHtml(error)}</p>` : ""}
      ${result}
      <h2 class="section">Saved cards</h2>
      ${list}
    </main>
    <footer>Preview is unofficial. It only reads what the URL returns.</footer>
  </div>
</body>
</html>`;
}

const port = Number(process.env.PORT || 3000);
app.listen(port, "0.0.0.0", () => {
  console.log(`Preview listening on ${port}`);
});

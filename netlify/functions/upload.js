// POST /.netlify/functions/upload
// Headers: x-upload-password
// Two actions (no large file ever passes through this function):
//   { action: "sign", filename, contentType }  -> { uploadUrl, publicUrl }
//   { action: "save", song:{...} }             -> appends the song to catalog.json
//   { action: "links", id, youtube?, facebook?, youtubeShort?, facebookReel? } -> records where a video / Reel was posted
// Back-compat: a body with { song } and no action is treated as "save".
const { getJSON, putJSON, presignPut, CATALOG_KEY, json } = require("./_r2");

const UPLOAD_PASSWORD = process.env.UPLOAD_PASSWORD;
const clip = (s, n) => String(s == null ? "" : s).slice(0, n).trim();
const slug = (s) => clip(s, 60).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "song";

// Per-line lyric timestamps (seconds), one per lyric line, for karaoke-style
// syncing. Returns a clean numeric array, or null if there's nothing usable.
const sanitizeTimings = (v) => {
  if (!Array.isArray(v) || v.length === 0) return null;
  const out = v.slice(0, 500).map((t) => {
    const n = Number(t);
    return isFinite(n) ? Math.max(0, Math.min(7200, n)) : 0;
  });
  return out.length ? out : null;
};

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "Method not allowed" });

  const pw = event.headers["x-upload-password"] || event.headers["X-Upload-Password"];
  if (!UPLOAD_PASSWORD || pw !== UPLOAD_PASSWORD) return json(401, { error: "Wrong or missing password" });

  let body;
  try { body = JSON.parse(event.body || "{}"); }
  catch { return json(400, { error: "Bad JSON" }); }

  const action = body.action || (body.song ? "save" : "");

  // ---- 0) Verify the password (used to enter band mode without uploading) ----
  // Reaching here means the password check above already passed.
  if (action === "verify") {
    return json(200, { ok: true });
  }

  // ---- 1) Hand out a presigned URL so the browser uploads straight to R2 ----
  if (action === "sign") {
    const ct = clip(body.contentType, 80) || "audio/mpeg";
    const isVideo = /^video\/(mp4|webm|quicktime)$/.test(ct);
    if (!/^audio\//.test(ct) && !isVideo) return json(400, { error: "Only audio or video files are allowed" });
    const ext = (clip(body.filename, 120).match(/\.[a-z0-9]+$/i) || [".mp3"])[0].toLowerCase();
    const base = slug(body.titleHint || body.filename || "song");
    const key = `${isVideo ? "video" : "audio"}/${base}-${Date.now().toString(36)}${ext}`;
    try {
      const { uploadUrl, publicUrl } = await presignPut(key, ct);
      return json(200, { ok: true, uploadUrl, publicUrl });
    } catch (err) {
      return json(500, { error: "Could not create upload URL", detail: String(err.message || err) });
    }
  }

  // ---- 2) Save the song into the catalog ----
  if (action === "save") {
    const song = body.song || {};
    const title = clip(song.title, 160);
    if (!title) return json(400, { error: "Song title is required" });

    const entry = {
      id: slug(title) + "-" + Date.now().toString(36),
      title,
      talk:    clip(song.talk, 200),
      speaker: clip(song.speaker, 120),
      session: clip(song.session, 80),
      theme:   clip(song.theme, 80),
      style:   clip(song.style, 120),
      talkUrl: clip(song.talkUrl, 500),
      youtube: clip(song.youtube, 200),
      audioUrl: clip(song.audioUrl, 500),
      videoUrl: clip(song.videoUrl, 500),
      reelUrl: clip(song.reelUrl, 500),
      previewStart: Math.max(0, Math.min(3600, parseInt(song.previewStart, 10) || 0)),
      previewEnd: Math.max(0, Math.min(3600, parseInt(song.previewEnd, 10) || 0)),
      duration: Math.max(0, Math.min(3600, parseInt(song.duration, 10) || 0)),
      lyrics:  clip(song.lyrics, 8000),
      lyricsDelay: (song.lyricsDelay===""||song.lyricsDelay==null)?35:Math.max(0,Math.min(120,parseInt(song.lyricsDelay,10)||0)),
      lyricsEnd: (song.lyricsEnd===""||song.lyricsEnd==null)?20:Math.max(0,Math.min(120,parseInt(song.lyricsEnd,10)||0)),
      lyricTimings: sanitizeTimings(song.lyricTimings) || undefined,
      blurb:   clip(song.blurb, 400),
      addedAt: new Date().toISOString(),
    };

    try {
      const catalog = await getJSON(CATALOG_KEY, { songs: [] });
      catalog.songs = catalog.songs || [];
      catalog.songs.unshift(entry);
      await putJSON(CATALOG_KEY, catalog);
      return json(200, { ok: true, entry });
    } catch (err) {
      return json(500, { error: "Could not update catalog", detail: String(err.message || err) });
    }
  }

  // ---- 2b) Record where a video was posted (Publish kit) ----
  // Only touches the two link fields, so nothing else on the song can be
  // blanked by accident. { action:"links", id, youtube?, facebook? }
  if (action === "links") {
    const id = clip(body.id, 120);
    if (!id) return json(400, { error: "Missing song id" });
    try {
      const catalog = await getJSON(CATALOG_KEY, { songs: [] });
      const songs = catalog.songs || [];
      const i = songs.findIndex((x) => x.id === id);
      if (i < 0) return json(404, { error: "Song not found" });
      const next = { ...songs[i], updatedAt: new Date().toISOString() };
      if (body.youtube !== undefined) next.youtube = clip(body.youtube, 200);
      if (body.facebook !== undefined) next.facebook = clip(body.facebook, 300);
      if (body.youtubeShort !== undefined) next.youtubeShort = clip(body.youtubeShort, 200);
      if (body.facebookReel !== undefined) next.facebookReel = clip(body.facebookReel, 300);
      if (body.ytIntro !== undefined) next.ytIntro = clip(body.ytIntro, 1500);
      songs[i] = next;
      catalog.songs = songs;
      await putJSON(CATALOG_KEY, catalog);
      return json(200, { ok: true, entry: next });
    } catch (err) {
      return json(500, { error: "Could not save links", detail: String(err.message || err) });
    }
  }

  // ---- 2c) The talk & lyrics side-by-side map from the Studio ----
  // { action:"companion", id, data:{ v, talkUrl, anchors:{p:"opening words"}, lines:[{ i, text, section, t, p, phrase }] } }
  // Stored beside the catalog (companion/<id>.json); the song gets a small flag.
  // No talk text is kept: the app reads the talk itself when someone opens the view.
  if (action === "companion") {
    const id = clip(body.id, 120);
    const d = body.data || {};
    if (!id || !Array.isArray(d.lines) || !d.lines.length) return json(400, { error: "Need a song id and the lines" });
    const lines = d.lines.slice(0, 300).map((l) => ({
      i: Math.max(0, parseInt(l.i, 10) || 0),
      text: clip(l.text, 200),
      section: clip(l.section, 40),
      t: (typeof l.t === "number" && isFinite(l.t)) ? Math.max(0, Math.min(7200, Math.round(l.t * 100) / 100)) : null,
      p: Number.isInteger(l.p) && l.p >= 0 && l.p < 1000 ? l.p : -1,
      phrase: clip(l.phrase, 300),
    }));
    const anchors = {};
    for (const [k, v] of Object.entries(d.anchors || {}).slice(0, 400)) { const n = parseInt(k, 10); if (n >= 0 && n < 1000) anchors[n] = clip(v, 160); }
    const doc = { v: 1, talkUrl: clip(d.talkUrl, 500), talkTitle: clip(d.talkTitle, 200), speaker: clip(d.speaker, 120),
      paragraphCount: Math.max(0, parseInt(d.paragraphCount, 10) || 0), anchors, lines, at: new Date().toISOString() };
    try {
      const catalog = await getJSON(CATALOG_KEY, { songs: [] });
      const songs = catalog.songs || [];
      const i = songs.findIndex((x) => x.id === id);
      if (i < 0) return json(404, { error: "Song not found" });
      await putJSON(`companion/${id}.json`, doc);
      songs[i] = { ...songs[i], companion: { lines: lines.length, found: lines.filter((l) => l.p >= 0).length, at: doc.at }, updatedAt: doc.at };
      catalog.songs = songs;
      await putJSON(CATALOG_KEY, catalog);
      return json(200, { ok: true, companion: songs[i].companion });
    } catch (err) {
      return json(500, { error: "Could not save the talk & lyrics view", detail: String(err.message || err) });
    }
  }

  // ---- 3) Update an existing song in the catalog ----
  if (action === "update") {
    const song = body.song || {};
    const id = clip(song.id, 120);
    if (!id) return json(400, { error: "Missing song id" });
    try {
      const catalog = await getJSON(CATALOG_KEY, { songs: [] });
      const songs = catalog.songs || [];
      const i = songs.findIndex((x) => x.id === id);
      if (i < 0) return json(404, { error: "Song not found" });
      const cur = songs[i];
      songs[i] = {
        ...cur,
        title:   clip(song.title, 160) || cur.title,
        talk:    clip(song.talk, 200),
        speaker: clip(song.speaker, 120),
        session: clip(song.session, 80),
        theme:   clip(song.theme, 80),
        style:   clip(song.style, 120),
        talkUrl: clip(song.talkUrl, 500),
        youtube: clip(song.youtube, 200),
        audioUrl: clip(song.audioUrl, 500) || cur.audioUrl,
        videoUrl: song.videoUrl === "" ? "" : (clip(song.videoUrl, 500) || cur.videoUrl || ""),
        reelUrl: song.reelUrl === "" ? "" : (clip(song.reelUrl, 500) || cur.reelUrl || ""),
        previewStart: Math.max(0, Math.min(3600, parseInt(song.previewStart, 10) || 0)),
      previewEnd: Math.max(0, Math.min(3600, parseInt(song.previewEnd, 10) || 0)),
        duration: Math.max(0, Math.min(3600, parseInt(song.duration, 10) || 0)),
        lyrics:  clip(song.lyrics, 8000),
      lyricsDelay: (song.lyricsDelay===""||song.lyricsDelay==null)?35:Math.max(0,Math.min(120,parseInt(song.lyricsDelay,10)||0)),
      lyricsEnd: (song.lyricsEnd===""||song.lyricsEnd==null)?20:Math.max(0,Math.min(120,parseInt(song.lyricsEnd,10)||0)),
        lyricTimings: sanitizeTimings(song.lyricTimings) || cur.lyricTimings,
        blurb:   clip(song.blurb, 400),
        updatedAt: new Date().toISOString(),
      };
      catalog.songs = songs;
      await putJSON(CATALOG_KEY, catalog);
      return json(200, { ok: true, entry: songs[i] });
    } catch (err) {
      return json(500, { error: "Could not update song", detail: String(err.message || err) });
    }
  }

  // ---- 4) Delete a song from the catalog ----
  if (action === "delete") {
    const id = clip(body.id, 120);
    if (!id) return json(400, { error: "Missing song id" });
    try {
      const catalog = await getJSON(CATALOG_KEY, { songs: [] });
      catalog.songs = (catalog.songs || []).filter((x) => x.id !== id);
      await putJSON(CATALOG_KEY, catalog);
      return json(200, { ok: true });
    } catch (err) {
      return json(500, { error: "Could not delete song", detail: String(err.message || err) });
    }
  }

  return json(400, { error: "Unknown action" });
};

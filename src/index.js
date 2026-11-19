require("dotenv").config();
const express = require("express");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder, ChannelType, PermissionFlagsBits } = require("discord.js");
const { loadSettings, saveSettings, publicSettings } = require("./config");
const { setDiscordClient, logEvent, getRecentLogs, readAllLogs, clearRecentLogs, sendWebhook } = require("./logger");
const { previewSync, runSync } = require("./sync");
const { createSettingsBackup, restoreSettingsBackup } = require("./backup");

const app = express();
const HOST = process.env.HOST || "0.0.0.0";
const PORT = Number(process.env.PORT || 3000);
const INTERVAL_MS = 10 * 60 * 1000;
let autoRunning = false; // Deliberately reset to STOPPED every time the app starts.
let interval = null, lastCheckAt = null, lastResult = null, discordClient = null;

app.disable("x-powered-by");
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  next();
});
app.use(express.json({ limit: "32kb" }));
app.use(express.static(path.join(__dirname, "..", "public")));

function getState() { return { autoRunning, intervalMinutes: 10, lastCheckAt, lastResult }; }
async function checkNow(source) {
  lastCheckAt = new Date().toISOString();
  lastResult = await runSync();
  const details = {
    device: "Windows",
    trigger: source,
    successful: Boolean(lastResult.ok),
    changed: (lastResult.changes || []).filter(x => x.status === "changed").length
  };
  await logEvent(lastResult.ok ? "info" : "error", "Synchronization check completed (" + source + ").", details);
  const changes = (lastResult.changes || []).map(x => x.service + ": " + (x.status || (x.ok ? "readable" : "failed")) + (x.add ? " (add " + x.add + ")" : "") + (x.error ? " — " + x.error : "")).join(nl);
  await sendWebhook(lastResult.ok ? "Timer Sync · Sync successful" : "Timer Sync · Sync failed", String(lastResult.message || "Sync check completed.") + (changes ? nl + changes : ""), details);
  return lastResult;
}

// Schedule against wall-clock boundaries (:00, :10, :20, ...), rather than
// measuring ten minutes from app start or from the end of the last check.
function scheduleNextBoundary() {
  if (!autoRunning) return;
  const delay = INTERVAL_MS - (Date.now() % INTERVAL_MS);
  interval = setTimeout(async () => {
    interval = null;
    if (!autoRunning) return;
    try {
      await checkNow("automatic");
    } catch (e) {
      await logEvent("error", "Automatic check failed.", { error: e.message });
    }
    // Recompute from the clock after the check; if it ran long, skip missed
    // boundaries rather than launching overlapping catch-up checks.
    if (autoRunning) scheduleNextBoundary();
  }, delay);
}

function startScheduler() {
  if (autoRunning) return false;
  autoRunning = true;
  scheduleNextBoundary();
  logEvent("info", "Automatic sync started. First check will run at the next 10-minute clock boundary.", { interval: "10 minutes", schedule: "wall-clock boundaries" });
  return true;
}
function stopScheduler() {
  if (!autoRunning) return false;
  autoRunning = false;
  if (interval) clearTimeout(interval);
  interval = null;
  logEvent("info", "Automatic sync stopped.");
  return true;
}

function filterLogs(entries, q, level) {
  let out = entries;
  if (level) out = out.filter(x => String(x.level || "") === level);
  if (q) {
    const needle = q.toLowerCase();
    out = out.filter(x => (String(x.message || "") + " " + JSON.stringify(x.details || {})).toLowerCase().includes(needle));
  }
  return out;
}
function parseDateStart(value) { return value ? new Date(value + "T00:00:00").getTime() : NaN; }
function parseDateEnd(value) { return value ? new Date(value + "T23:59:59.999").getTime() : NaN; }
function reportWindow(period, dateStr, startStr, endStr) {
  const ref = dateStr ? new Date(dateStr + "T12:00:00") : new Date();
  if (Number.isNaN(ref.getTime())) throw new Error("Invalid date");
  let start, end, label;
  if (period === "custom") {
    const s = parseDateStart(startStr), e = parseDateEnd(endStr);
    if (Number.isNaN(s) || Number.isNaN(e) || e < s) throw new Error("Invalid custom range");
    start = s; end = e; label = startStr + " to " + endStr;
  } else if (period === "weekly") {
    const d = new Date(ref); const day = (d.getDay() + 6) % 7; d.setHours(0,0,0,0); d.setDate(d.getDate() - day);
    start = d.getTime(); const e = new Date(d); e.setDate(e.getDate() + 6); e.setHours(23,59,59,999); end = e.getTime();
    label = "Week of " + d.toISOString().slice(0,10);
  } else if (period === "monthly") {
    const d = new Date(ref.getFullYear(), ref.getMonth(), 1);
    start = d.getTime(); const e = new Date(ref.getFullYear(), ref.getMonth() + 1, 0); e.setHours(23,59,59,999); end = e.getTime();
    label = d.toISOString().slice(0,7);
  } else if (period === "yearly") {
    const d = new Date(ref.getFullYear(), 0, 1); start = d.getTime();
    const e = new Date(ref.getFullYear(), 11, 31); e.setHours(23,59,59,999); end = e.getTime();
    label = String(ref.getFullYear());
  } else { // daily
    const d = new Date(ref); d.setHours(0,0,0,0); start = d.getTime();
    const e = new Date(ref); e.setHours(23,59,59,999); end = e.getTime();
    label = d.toISOString().slice(0,10);
  }
  return { start, end, label };
}
function buildReport(entries, period, dateStr, startStr, endStr) {
  const { start, end, label } = reportWindow(period || "daily", dateStr, startStr, endStr);
  const inRange = entries.filter(x => { const t = Date.parse(x.at); return Number.isFinite(t) && t >= start && t <= end; });
  const services = { chaster: 0, chastify: 0, emlalock: 0 };
  let syncEvents = 0, manualLike = 0, errors = 0, addedEvents = 0, autoCount = 0, manualCount = 0;
  for (const e of inRange) {
    const msg = String(e.message || "");
    const details = e.details || {};
    if (e.level === "error") errors++;
    if (/sync finished|synchronization check completed/i.test(msg)) syncEvents++;
    if (/timer synchronized/i.test(msg)) {
      addedEvents++;
      autoCount++;
      const m = msg.match(/^(chaster|chastify|emlalock):/i);
      const svc = m ? m[1].toLowerCase() : null;
      let sec = Number(details.addedSeconds ?? details.addSeconds);
      if (!Number.isFinite(sec) && typeof details.addedTime === "string") {
        sec = 0;
        for (const p of [...details.addedTime.matchAll(/(\d+)(d|h|m|s)/g)]) sec += Number(p[1]) * ({d:86400,h:3600,m:60,s:1}[p[2]] || 0);
      }
      if (svc && Number.isFinite(sec) && sec > 0) services[svc] += sec;
    }
  }
  const startLabel = new Date(start).toISOString().slice(0,10);
  const endLabel = new Date(end).toISOString().slice(0,10);
  return { label, start, end, startLabel, endLabel, total: inRange.length, syncEvents, addedEvents, errors, autoCount, manualCount, services, entries: inRange.slice(0, 500) };
}

function recordedTimeAddedByService(entries) {
  const totals = { chaster: 0, chastify: 0, emlalock: 0 };
  for (const e of entries) {
    if (String(e.level || "") !== "success") continue;
    const msg = String(e.message || "");
    const m = msg.match(/^(chaster|chastify|emlalock): timer synchronized\./i);
    if (!m) continue;
    const svc = m[1].toLowerCase();
    const details = e.details || {};
    let sec = Number(details.addedSeconds);
    if (!Number.isFinite(sec) && typeof details.addedTime === "string") {
      sec = 0;
      for (const p of [...details.addedTime.matchAll(/(\d+)(d|h|m|s)/g)]) sec += Number(p[1]) * ({d:86400,h:3600,m:60,s:1}[p[2]] || 0);
    }
    if (Number.isFinite(sec) && sec > 0) totals[svc] += sec;
  }
  return totals;
}

app.get("/api/state", (_req, res) => res.json(getState()));
app.get("/api/time-added", (_req, res) => {
  const totals = recordedTimeAddedByService(readAllLogs());
  res.json({ totals, note: "Includes successful recorded sync additions. Totals reflect retained activity history." });
});
app.get("/api/logs", (req, res) => {
  const entries = filterLogs(readAllLogs(), String(req.query.q || "").trim(), String(req.query.level || "").trim());
  res.json(entries.slice(0, Number(req.query.limit) > 0 ? Math.min(Number(req.query.limit), 2000) : 500));
});
app.get("/api/logs.csv", (req, res) => {
  const entries = filterLogs(readAllLogs(), String(req.query.q || "").trim(), String(req.query.level || "").trim());
  const escCsv = v => '"' + String(v ?? "").replace(/"/g, '""') + '"';
  const lines = ["at,level,message,details"];
  for (const e of entries) lines.push([e.at, e.level, e.message, JSON.stringify(e.details || {})].map(escCsv).join(","));
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", "attachment; filename=activity-logs.csv");
  res.send(lines.join("\n"));
});
app.get("/api/reports", (req, res) => {
  try {
    const report = buildReport(readAllLogs(), req.query.period, req.query.date, req.query.start, req.query.end);
    res.json(report);
  } catch (e) { res.status(400).json({ ok: false, message: e.message }); }
});
app.get("/api/reports.csv", (req, res) => {
  try {
    const report = buildReport(readAllLogs(), req.query.period, req.query.date, req.query.start, req.query.end);
    const escCsv = v => '"' + String(v ?? "").replace(/"/g, '""') + '"';
    const lines = ["period,label,total,syncEvents,addedEvents,errors,chasterSeconds,chastifySeconds,emlalockSeconds"];
    lines.push([req.query.period || "daily", report.label, report.total, report.syncEvents, report.addedEvents, report.errors, report.services.chaster, report.services.chastify, report.services.emlalock].map(escCsv).join(","));
    lines.push(""); lines.push("at,level,message,details");
    for (const e of report.entries) lines.push([e.at, e.level, e.message, JSON.stringify(e.details || {})].map(escCsv).join(","));
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=report.csv");
    res.send(lines.join("\n"));
  } catch (e) { res.status(400).json({ ok: false, message: e.message }); }
});
app.get("/api/preview", async (_req, res) => {
  try { res.json(await previewSync()); }
  catch (e) { res.status(500).json({ ok: false, message: e.message }); }
});
app.post("/api/start", (_req, res) => res.json({ ok: true, changed: startScheduler(), ...getState() }));
app.post("/api/stop", (_req, res) => res.json({ ok: true, changed: stopScheduler(), ...getState() }));
app.post("/api/sync", async (_req, res) => {
  try {
    const result = await checkNow("manual");
    res.status(result.ok ? 200 : 400).json(result);
  } catch (e) { res.status(500).json({ ok: false, message: e.message }); }
});
app.get("/api/settings", (_req, res) => res.json(publicSettings(loadSettings())));

app.post("/api/backup", (req, res) => {
  const passphrase = req.body && req.body.passphrase;
  if (typeof passphrase !== "string" || passphrase.length < 12 || passphrase.length > 1024) {
    return res.status(400).json({ ok: false, message: "Use a backup passphrase of at least 12 characters." });
  }
  try {
    res.json({ ok: true, backup: createSettingsBackup(loadSettings(), passphrase) });
  } catch {
    res.status(500).json({ ok: false, message: "Could not create settings backup." });
  }
});
app.post("/api/restore", async (req, res) => {
  const passphrase = req.body && req.body.passphrase;
  if (typeof passphrase !== "string" || passphrase.length < 12 || passphrase.length > 1024) {
    return res.status(400).json({ ok: false, message: "Enter the backup passphrase (at least 12 characters)." });
  }
  try {
    const settings = restoreSettingsBackup(req.body.backup, passphrase);
    stopScheduler();
    saveSettings(settings);
    await logEvent("warning", "Settings restored from an encrypted backup. Automatic sync remains stopped.", {
      enabledIntegrations: Object.entries(settings.integrations).filter(([, v]) => v.enabled).map(([k]) => k).join(", ") || "none"
    });
    res.json({ ok: true, message: "Settings restored. Automatic sync is stopped. Restart the app to apply Discord bot settings." });
  } catch (e) {
    res.status(400).json({ ok: false, message: e.message || "Could not restore settings backup." });
  }
});
app.post("/api/factory-reset", async (_req, res) => {
  try {
    stopScheduler();
    if (discordClient) {
      try { await discordClient.destroy(); } catch {}
      discordClient = null;
      setDiscordClient(null);
    }
    const dataDir = path.join(process.cwd(), "data");
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(path.join(process.cwd(), ".env"), { force: true });
    clearRecentLogs();
    lastCheckAt = null;
    lastResult = null;
    autoRunning = false;
    interval = null;
    res.json({ ok: true, message: "Factory reset complete. Local settings, encrypted credentials, and local logs were deleted. Automatic sync is stopped." });
  } catch (e) {
    res.status(500).json({ ok: false, message: "Factory reset failed: " + e.message });
  }
});

app.post("/api/settings", async (req, res) => {
  const body = req.body || {};
  const settings = loadSettings();
  if (body.discordLogChannelId !== undefined) settings.discordLogChannelId = String(body.discordLogChannelId).trim().slice(0, 100);
  if (body.discordClientId !== undefined) settings.discordClientId = String(body.discordClientId).trim().slice(0, 100);
  if (body.discordGuildId !== undefined) settings.discordGuildId = String(body.discordGuildId).trim().slice(0, 100);
  if (body.discordBotToken && String(body.discordBotToken).trim()) settings.discordBotToken = String(body.discordBotToken).trim();
  if (body.clearDiscordBotToken === true) {
    settings.discordBotToken = "";
    settings.discordClientId = "";
    settings.discordGuildId = "";
    settings.discordLogChannelId = "";
  }
  if (body.maxAdditionSeconds !== undefined) {
    const n = Number(body.maxAdditionSeconds);
    if (!Number.isInteger(n) || n < 0 || n > 365 * 86400) return res.status(400).json({ ok: false, message: "Maximum addition must be between 0 and 365 days." });
    settings.maxAdditionSeconds = n;
  }
  for (const name of ["chaster", "chastify", "emlalock"]) {
    const incoming = body.integrations && body.integrations[name];
    if (!incoming) continue;
    settings.integrations[name].enabled = Boolean(incoming.enabled);
    if (incoming.timerId !== undefined) settings.integrations[name].timerId = String(incoming.timerId).trim().slice(0, 200);
    if (incoming.userId !== undefined) settings.integrations[name].userId = String(incoming.userId).trim().slice(0, 100);
    if (typeof incoming.apiToken === "string" && incoming.apiToken.trim()) settings.integrations[name].apiToken = incoming.apiToken.trim();
    if (incoming.clearToken === true) settings.integrations[name].apiToken = "";
  }
  try {
    saveSettings(settings);
    await logEvent("info", "Setup settings saved.", {
      enabledIntegrations: Object.entries(settings.integrations).filter(([, v]) => v.enabled).map(([k]) => k).join(", ") || "none",
      discordTokenConfigured: Boolean(settings.discordBotToken)
    });
    const message = settings.discordBotToken
      ? "Saved. Restart the app to connect the Discord bot; the Application / Client ID and Server / Guild ID will be detected automatically after it connects."
      : "Saved.";
    res.json({ ok: true, message });
  } catch (e) { res.status(500).json({ ok: false, message: "Could not save settings: " + e.message }); }
});

async function startDiscord() {
  const initial = loadSettings();
  const token = initial.discordBotToken;
  if (!token) {
    console.log("Discord is not configured yet. Paste a bot token in Setup, then restart the app.");
    return;
  }
  try {
    discordClient = new Client({ intents: [GatewayIntentBits.Guilds] });
    setDiscordClient(discordClient);

    const command = new SlashCommandBuilder().setName("timesync").setDescription("Control the local time sync bot")
      .addSubcommand(s => s.setName("status").setDescription("Show automatic sync status"))
      .addSubcommand(s => s.setName("start").setDescription("Start checks every 10 minutes"))
      .addSubcommand(s => s.setName("stop").setDescription("Stop automatic checks"))
      .addSubcommand(s => s.setName("preview").setDescription("Preview timer differences"))
      .addSubcommand(s => s.setName("run").setDescription("Run a manual sync now"));

    discordClient.once("ready", async () => {
      try {
        const settings = loadSettings();
        let changed = false;
        const appId = String(discordClient.application?.id || discordClient.user?.id || "");
        if (/^\d+$/.test(appId) && settings.discordClientId !== appId) {
          settings.discordClientId = appId;
          changed = true;
          await logEvent("info", "Detected Discord Application / Client ID automatically.", { clientId: appId });
        }

        let guild = null;
        const configuredGuildId = String(settings.discordGuildId || "");
        if (/^\d+$/.test(configuredGuildId)) guild = discordClient.guilds.cache.get(configuredGuildId) || null;
        if (!guild && discordClient.guilds.cache.size === 1) {
          guild = discordClient.guilds.cache.first();
          if (guild && settings.discordGuildId !== guild.id) {
            settings.discordGuildId = guild.id;
            changed = true;
            await logEvent("info", "Automatically selected the Discord server because the bot is in exactly one server.", { guildId: guild.id, guildName: guild.name });
          }
        } else if (!guild && discordClient.guilds.cache.size > 1) {
          await logEvent("warning", "The bot is in multiple Discord servers. Set the Server / Guild ID in Setup to choose which server to manage.", { guildCount: discordClient.guilds.cache.size });
        } else if (!guild) {
          await logEvent("info", "Discord bot is authenticated and waiting for a server invitation.", {});
        }

        if (guild) {
          let channel = null;
          const configuredChannelId = String(settings.discordLogChannelId || "");
          if (/^\d+$/.test(configuredChannelId)) channel = guild.channels.cache.get(configuredChannelId) || null;
          if (!channel) channel = guild.channels.cache.find(c => c.type === ChannelType.GuildText && c.name.toLowerCase() === "bot") || null;
          if (!channel) {
            try {
              channel = await guild.channels.create({ name: "bot", type: ChannelType.GuildText, topic: "Time Sync Bot status updates and logs", reason: "Create the Time Sync Bot channel" });
              await logEvent("info", "Created #bot channel automatically.", { guildId: guild.id, channelId: channel.id });
            } catch (e) {
              await logEvent("warning", "Could not create #bot automatically. Grant Manage Channels or create a text channel named bot.", { error: e.message });
            }
          }
          if (channel && settings.discordLogChannelId !== channel.id) {
            settings.discordLogChannelId = channel.id;
            changed = true;
            await logEvent("info", "Saved the Discord #bot channel automatically.", { channelId: channel.id });
          }
        }

        if (changed) saveSettings(settings);

        const effectiveClientId = settings.discordClientId || appId;
        const rest = new REST({ version: "10" }).setToken(token);
        if (/^\d+$/.test(effectiveClientId)) {
          if (guild) {
            await rest.put(Routes.applicationGuildCommands(effectiveClientId, guild.id), { body: [command.toJSON()] });
            await logEvent("info", "Slash commands synced to the selected Discord server.", { guildId: guild.id });
          } else {
            await rest.put(Routes.applicationCommands(effectiveClientId), { body: [command.toJSON()] });
            await logEvent("info", "Slash commands registered globally. They will appear after Discord propagation; invite the bot to a server to finish setup.", {});
          }
        }

        console.log("Discord bot connected as " + (discordClient.user ? discordClient.user.tag : "bot") + ".");
      } catch (e) {
        await logEvent("error", "Discord post-connect setup failed.", { error: e.message });
        console.error("Discord setup failed:", e.message);
      }
    });

    discordClient.on("interactionCreate", async interaction => {
      if (!interaction.isChatInputCommand() || interaction.commandName !== "timesync") return;
      const sub = interaction.options.getSubcommand();
      if (sub === "status") return interaction.reply({ ephemeral: true, content: "Automatic mode: " + (autoRunning ? "RUNNING" : "STOPPED") + "\nInterval: 10 minutes\nSchedule: wall-clock boundaries (:00, :10, :20, ...)\nLast check: " + (lastCheckAt || "Never") });
      if (sub === "start") return interaction.reply({ ephemeral: true, content: startScheduler() ? "Automatic sync enabled. First check is at the next 10-minute clock boundary; then every 10 minutes." : "Automatic sync is already running." });
      if (sub === "stop") return interaction.reply({ ephemeral: true, content: stopScheduler() ? "Automatic sync stopped. Manual sync remains available." : "Automatic sync is already stopped." });
      if (sub === "preview") {
        await interaction.deferReply({ ephemeral: true });
        const p = await previewSync();
        const text = p.ok ? (p.writable ? "" : "PREVIEW ONLY — no timer changes sent.\n") + "Target: " + p.target + "\n" + p.changes.map(x => x.service + ": " + x.before + " → " + x.target + " (add " + x.add + ")").join("\n") : p.message;
        return interaction.editReply(text.slice(0, 1900));
      }
      if (sub === "run") {
        await interaction.deferReply({ ephemeral: true });
        const r = await checkNow("Discord manual");
        const text = r.ok ? "Manual sync result. Target: " + r.target + "\n" + (r.changes || []).map(x => x.service + ": " + x.status + (x.add ? " (add " + x.add + ")" : "") + (x.error ? " — " + x.error : "")).join("\n") : r.message;
        return interaction.editReply(text.slice(0, 1900));
      }
    });

    await discordClient.login(token);
  } catch (e) {
    setDiscordClient(null);
    discordClient = null;
    console.error("Discord setup failed:", e.message);
  }
}

function getLocalIPv4Addresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      addresses.push({ name, address: entry.address });
    }
  }
  // Prefer ordinary physical/Wi-Fi adapters over common virtual adapters.
  addresses.sort((a, b) => {
    const virtual = /virtual|vethernet|wsl|docker|vmware|virtualbox|loopback/i;
    return Number(virtual.test(a.name)) - Number(virtual.test(b.name));
  });
  return addresses;
}

app.listen(PORT, HOST, async () => {
  const addresses = getLocalIPv4Addresses();
  if (HOST === "0.0.0.0" || HOST === "::") {
    if (addresses.length) {
      console.log("Dashboard URLs:");
      for (const entry of addresses) console.log("  http://" + entry.address + ":" + PORT + " (" + entry.name + ")");
    } else {
      console.log("Dashboard: http://127.0.0.1:" + PORT);
    }
  } else {
    console.log("Dashboard: http://" + HOST + ":" + PORT);
  }
  console.warn("Network access is enabled when bound to 0.0.0.0. Use only on a trusted network; the dashboard has no login.");
  await logEvent("info", "Time Sync Bot started. Automatic sync is STOPPED by default.");
  await startDiscord();
  // Send a lightweight health report every six hours while this process is alive.
  setInterval(async () => {
    try {
      const preview = await previewSync();
      const details = {
        device: "Windows",
        automaticSync: autoRunning ? "running" : "stopped",
        lastCheck: lastCheckAt || "never",
        lastResult: lastResult ? (lastResult.ok ? "success" : "failure") : "not run yet",
        timersReadable: preview.ok ? "yes" : "no"
      };
      const summary = preview.ok
        ? "All configured timer readings are available. Current target: " + preview.target + "."
        : "Timer readings are incomplete or unavailable. " + String(preview.message || "Check the local dashboard.");
      await sendWebhook("Timer Sync · Periodic status report", summary, details);
    } catch (e) {
      await sendWebhook("Timer Sync · Periodic status report", "Status report could not complete; check the Windows dashboard.", { device: "Windows", error: e.message });
    }
  }, 6 * 60 * 60 * 1000);
});
process.on("SIGINT", () => { stopScheduler(); if (discordClient) discordClient.destroy(); process.exit(0); });
process.on("SIGTERM", () => { stopScheduler(); if (discordClient) discordClient.destroy(); process.exit(0); });

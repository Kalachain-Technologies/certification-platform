/**
 * Dashboard demo backend.
 *
 * Shows the real production flow:
 *   Admin dashboard (public/index.html)
 *     -> this server
 *       -> Supabase (stores participants)
 *       -> the moment someone is approved, automatically mints their
 *          certificate on-chain (no separate manual step, no terminal
 *          command -- this IS the "auto-mint on approval" requirement,
 *          just triggered by an API call instead of a raw DB webhook,
 *          which is functionally identical from the admin's point of view)
 *
 * Run: node dashboard-demo/server.js
 * Then open: http://localhost:3000
 */
require("dotenv").config();
const express = require("express");
const path = require("path");
const fs = require("fs");
const { ethers } = require("ethers");
const { createClient } = require("@supabase/supabase-js");
const multer = require("multer");
const XLSX = require("xlsx");

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } }); // 5MB cap

const app = express();

// panel.kalachain.in is served by a second Render service that still has the
// compromised deployer key. When this instance's key is compromised (or
// API_UPSTREAM is set), forward every /api call to the service that holds the
// current key instead of minting here. Must run before express.json() so the
// raw request body (JSON or file upload) is forwarded untouched.
const COMPROMISED_WALLETS = ["0xf9f6419b00ce83c1747c04a25729cb9b0352c21a"];
let keyIsCompromised = false;
try {
  const key = process.env.DEPLOYER_PRIVATE_KEY;
  keyIsCompromised = !!key && COMPROMISED_WALLETS.includes(new ethers.Wallet(key).address.toLowerCase());
} catch {}
const API_UPSTREAM = process.env.API_UPSTREAM ||
  (keyIsCompromised ? "https://certification-platform-xelj.onrender.com" : null);
if (API_UPSTREAM) {
  console.warn(`Forwarding /api requests to ${API_UPSTREAM}${keyIsCompromised ? " (this instance has a compromised key)" : ""}`);
  app.use("/api", async (req, res) => {
    try {
      const hasBody = !["GET", "HEAD"].includes(req.method);
      const headers = {};
      if (req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];
      const upstream = await fetch(API_UPSTREAM + req.originalUrl, {
        method: req.method,
        headers,
        ...(hasBody ? { body: req, duplex: "half" } : {}),
      });
      res.status(upstream.status);
      const type = upstream.headers.get("content-type");
      if (type) res.set("content-type", type);
      res.send(Buffer.from(await upstream.arrayBuffer()));
    } catch (err) {
      res.status(502).json({ error: `Could not reach the minting server: ${err.message}` });
    }
  });
}

// 3 MB leaves room for the Fine Arts logo/signature images (sent as data URLs).
app.use(express.json({ limit: "3mb" }));
app.use(express.static(path.join(__dirname, "public")));

// --- Supabase setup ---
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.error("ERROR: SUPABASE_URL and SUPABASE_ANON_KEY must be set in .env");
  console.error("See dashboard-demo/SUPABASE_SETUP.md for setup steps.");
  process.exit(1);
}
const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// --- Blockchain setup (reuses the same contract already deployed) ---
const artifact = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "build", "CertificateSBT.json"), "utf8")
);
const deployment = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "build", "deployment.json"), "utf8")
);
const RPC_URL =
  deployment.network === "polygon"
    ? process.env.POLYGON_MAINNET_RPC_URL
    : process.env.POLYGON_AMOY_RPC_URL;
const PRIVATE_KEY = process.env.DEPLOYER_PRIVATE_KEY;

let contract = null;
let PLATFORM_WALLET_ADDRESS = null;
function getContract() {
  if (!contract) {
    if (!RPC_URL || !PRIVATE_KEY) {
      throw new Error("RPC URL (POLYGON_AMOY_RPC_URL / POLYGON_MAINNET_RPC_URL) and DEPLOYER_PRIVATE_KEY must be set in .env");
    }
    const provider = new ethers.JsonRpcProvider(RPC_URL);
    const wallet = new ethers.Wallet(PRIVATE_KEY, provider);
    PLATFORM_WALLET_ADDRESS = wallet.address;
    contract = new ethers.Contract(deployment.address, artifact.abi, wallet);
  }
  return contract;
}

// Certificates are soulbound (non-transferable) -- students never need a
// wallet of their own. Every certificate mints to this one fixed platform
// wallet; the student's email is what identifies them and is used to send
// them their certificate link.
function getPlatformWalletAddress() {
  if (!PLATFORM_WALLET_ADDRESS) getContract(); // ensures wallet is initialized
  return PLATFORM_WALLET_ADDRESS;
}

function buildVerificationLink(txHash) {
  const isMainnet = deployment.network === "polygon";
  return isMainnet
    ? `https://polygonscan.com/tx/${txHash}`
    : `https://amoy.polygonscan.com/tx/${txHash}`;
}

// --- Sections ---
// "main" certificates are Kalachain-branded. "fine_arts" certificates show the
// host university at the top and Kalachain only as "Powered by" at the bottom.
// Main records omit these columns entirely so the table defaults apply.
// Only the evaluations table has artwork_category, so only evaluations pass
// { artwork: true }; sending it for participants/resource persons fails the insert.
function sectionFields(body, { artwork = false } = {}) {
  if (body.category !== "fine_arts") return { fields: {} };
  const text = (v) => String(v || "").trim() || null;
  const hostUniversity = text(body.hostUniversity);
  if (!hostUniversity) return { error: "Host University is required for Fine Arts certificates" };
  return {
    fields: {
      category: "fine_arts",
      host_university: hostUniversity,
      venue: text(body.venue),
      art_disciplines: text(body.artDisciplines),
      ...(artwork ? { artwork_category: text(body.artworkCategory) } : {}),
    },
  };
}

// Fine Arts certificates have no Resource Person line, so it is only required for Main.
const needsResourcePerson = (body) => body.category !== "fine_arts";

// --- Fine Arts branding: university logo + signature images, one record per
// host university. The certificate page looks it up by host_university.
const BRANDING_IMAGES = { logo: "logo", signatorySignature: "signatory_signature", coordinatorSignature: "coordinator_signature" };
const MAX_IMAGE_CHARS = 900 * 1024; // ~650 KB image; the dashboard shrinks uploads well below this

app.get("/api/fine-arts-branding", async (req, res) => {
  const university = String(req.query.university || "").trim();
  if (!university) return res.json(null);
  const { data, error } = await supabase
    .from("fine_arts_branding")
    .select("*")
    .eq("host_university", university)
    .maybeSingle();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Body: { hostUniversity, logo?, signatorySignature?, coordinatorSignature? }.
// An image field that is omitted keeps its current value; "" removes it.
app.post("/api/fine-arts-branding", async (req, res) => {
  const university = String(req.body.hostUniversity || "").trim();
  if (!university) return res.status(400).json({ error: "Host University is required" });
  const record = { host_university: university, updated_at: new Date().toISOString() };
  for (const [field, column] of Object.entries(BRANDING_IMAGES)) {
    if (!(field in req.body)) continue;
    const value = String(req.body[field] || "");
    if (value && !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value)) {
      return res.status(400).json({ error: `${field} must be a PNG, JPG or WebP image` });
    }
    if (value.length > MAX_IMAGE_CHARS) return res.status(400).json({ error: `${field} image is too large` });
    record[column] = value || null;
  }
  const { data, error } = await supabase
    .from("fine_arts_branding")
    .upsert(record, { onConflict: "host_university" })
    .select()
    .single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// --- API routes ---

// Participants whose certificate is being minted right now. The dashboard uses
// this to show "Minting…" (not a Retry button) while a mint is in flight, and
// approve refuses a second concurrent mint for the same participant.
const mintingParticipants = new Set();

// List all participants
app.get("/api/participants", async (req, res) => {
  const { data, error } = await supabase
    .from("participants")
    .select("*")
    .order("created_at", { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data.map((p) => ({ ...p, minting: mintingParticipants.has(String(p.id)) })));
});

// Register a new participant (the "registration" step)
app.post("/api/participants", async (req, res) => {
  const {
    name, email, workshopName, workshopBy, workshopByLabel, workshopDate, workshopEndDate,
    theme, themeLabel, convenerName, convenerTitle, collaboratingInstitution,
  } = req.body;
  if (!name || !email || !workshopName || (!workshopBy && needsResourcePerson(req.body))) {
    return res.status(400).json({ error: "name, email, workshopName, and workshopBy are required" });
  }
  const section = sectionFields(req.body);
  if (section.error) return res.status(400).json({ error: section.error });
  const { data, error } = await supabase
    .from("participants")
    .insert([{
      name,
      email,
      wallet_address: getPlatformWalletAddress(),
      workshop_name: workshopName,
      workshop_by: workshopBy,
      workshop_by_label: workshopByLabel === "Chief Resource Person" ? "Chief Resource Person" : "Resource Person",
      workshop_date: workshopDate || null,
      workshop_end_date: workshopEndDate || null,
      theme: theme || null,
      theme_label: theme ? (themeLabel || "Theme") : null,
      convener_name: convenerName || null,
      convener_title: convenerTitle || null,
      collaborating_institution: collaboratingInstitution || null,
      ...section.fields,
    }])
    .select();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data[0]);
});

// Approve a participant -> this AUTOMATICALLY triggers minting, right here.
// This is the core of the whole demo: one click, everything downstream
// happens with no further manual action.
app.post("/api/participants/:id/approve", async (req, res) => {
  const key = String(req.params.id);
  if (mintingParticipants.has(key)) {
    return res.status(409).json({ error: "This certificate is already being minted. Please wait a moment." });
  }
  mintingParticipants.add(key);
  try {
    await approveAndMint(req, res);
  } finally {
    mintingParticipants.delete(key);
  }
});

async function approveAndMint(req, res) {
  const { id } = req.params;

  // Never mint twice: approving again is only allowed to retry a failed mint.
  const { data: existing, error: fetchErr } = await supabase
    .from("participants")
    .select("certificate_status")
    .eq("id", id)
    .single();
  if (fetchErr) return res.status(500).json({ error: fetchErr.message });
  if (existing.certificate_status === "Issued") {
    return res.status(409).json({ error: "This participant's certificate has already been issued." });
  }

  // 1. Mark approved in Supabase
  const { data: updated, error: updateErr } = await supabase
    .from("participants")
    .update({ approval_status: "Approved" })
    .eq("id", id)
    .select();
  if (updateErr) return res.status(500).json({ error: updateErr.message });
  const participant = updated[0];

  // 2. Automatically mint -- no separate step, no manual trigger.
  try {
    const contractInstance = getContract();
    const tx = await contractInstance.issueCertificate(
      getPlatformWalletAddress(),
      0, // CertKind.PARTICIPATION
      participant.name,
      participant.workshop_name,
      ""
    );
    const receipt = await tx.wait();

    const parsedLogs = receipt.logs.map((log) => {
      try { return contractInstance.interface.parseLog(log); } catch { return null; }
    });
    const event = parsedLogs.find((e) => e && e.name === "CertificateIssued");
    const tokenId = event ? event.args.tokenId.toString() : null;
    const verificationLink = buildVerificationLink(tx.hash);

    // 3. Write the result back to Supabase so the dashboard shows it live
    const { data: final, error: finalErr } = await supabase
      .from("participants")
      .update({
        certificate_status: "Issued",
        token_id: tokenId,
        tx_hash: tx.hash,
        verification_link: verificationLink,
      })
      .eq("id", id)
      .select();
    if (finalErr) return res.status(500).json({ error: finalErr.message });

    res.json({ success: true, participant: final[0] });
  } catch (mintErr) {
    console.error("Minting failed:", mintErr.message);
    res.status(500).json({ error: `Approved, but minting failed: ${mintErr.message}` });
  }
}

// --- Phase 2: Evaluation routes ---

// List all evaluations
app.get("/api/evaluations", async (req, res) => {
  const { data, error } = await supabase
    .from("evaluations")
    .select("*")
    .order("created_at", { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Submit an evaluation AND mint its certificate in one action -- this is
// the Phase 2 equivalent of "Approve": one click, evaluation is recorded
// AND the graded certificate is minted automatically, no separate step.
// Correct common misspellings of "Evaluator"/"Evaluation" (e.g. "Chief evaluater")
// before they are saved and printed on a certificate.
function fixEvaluatorSpelling(str) {
  return String(str ?? "").replace(/\b([Ee])val(?:u|ua|au|uat)?(?:at|t)(e|o|a)r\b/g, "$1valuator")
    .replace(/\b([Ee])val(?:u|ua|au)?(?:at|t)ion\b/g, "$1valuation");
}

app.post("/api/evaluations", async (req, res) => {
  const {
    participantId, participantName, email, eventName,
    workshopBy, workshopByLabel, theme, themeLabel, convenerName, convenerTitle, collaboratingInstitution,
    evaluatorName, evaluatorTitle, marksTotal, marksMax, performanceMarks, vivaMarks, grade,
    evaluationParameters, comments, audioFeedbackUrl,
  } = req.body;

  if (!participantName || !email || !eventName || (!workshopBy && needsResourcePerson(req.body)) || !evaluatorName || !grade) {
    return res.status(400).json({
      error: "participantName, email, eventName, workshopBy, evaluatorName, and grade are required",
    });
  }
  if (!["A", "B", "C", "D"].includes(grade)) {
    return res.status(400).json({ error: "Grade must be A, B, C, or D" });
  }

  // Performance is marked out of 70 and Viva out of 30 (total out of 100).
  const toMark = (v) => (v === undefined || v === null || v === "" ? null : Number(v));
  const performance = toMark(performanceMarks);
  const viva = toMark(vivaMarks);
  if (performance !== null && !(Number.isInteger(performance) && performance >= 0 && performance <= 70)) {
    return res.status(400).json({ error: "Performance marks must be a whole number from 0 to 70" });
  }
  if (viva !== null && !(Number.isInteger(viva) && viva >= 0 && viva <= 30)) {
    return res.status(400).json({ error: "Viva marks must be a whole number from 0 to 30" });
  }
  const section = sectionFields(req.body, { artwork: true });
  if (section.error) return res.status(400).json({ error: section.error });

  // 1. Save the evaluation record first
  const { data: inserted, error: insertErr } = await supabase
    .from("evaluations")
    .insert([{
      participant_id: participantId || null,
      participant_name: participantName,
      email,
      wallet_address: getPlatformWalletAddress(),
      event_name: eventName,
      workshop_by: workshopBy,
      workshop_by_label: workshopByLabel === "Chief Resource Person" ? "Chief Resource Person" : "Resource Person",
      theme: theme || null,
      theme_label: theme ? (themeLabel || "Theme") : null,
      convener_name: convenerName || null,
      convener_title: convenerTitle || null,
      collaborating_institution: collaboratingInstitution || null,
      evaluator_name: evaluatorName,
      evaluator_title: fixEvaluatorSpelling(evaluatorTitle) || "Evaluator",
      performance_marks: performance,
      viva_marks: viva,
      marks_total: (performance !== null || viva !== null) ? (performance || 0) + (viva || 0) : (marksTotal || null),
      marks_max: marksMax || 100,
      grade,
      evaluation_parameters: evaluationParameters || null,
      comments: comments || "",
      audio_feedback_url: audioFeedbackUrl || "",
      ...section.fields,
    }])
    .select();
  if (insertErr) return res.status(500).json({ error: insertErr.message });
  const evaluation = inserted[0];

  // 2. Automatically mint the evaluation certificate -- kind = 1 (EVALUATION)
  try {
    const contractInstance = getContract();
    const tx = await contractInstance.issueCertificate(
      evaluation.wallet_address,
      1, // CertKind.EVALUATION
      evaluation.participant_name,
      evaluation.event_name,
      ""
    );
    const receipt = await tx.wait();

    const parsedLogs = receipt.logs.map((log) => {
      try { return contractInstance.interface.parseLog(log); } catch { return null; }
    });
    const event = parsedLogs.find((e) => e && e.name === "CertificateIssued");
    const tokenId = event ? event.args.tokenId.toString() : null;
    const verificationLink = buildVerificationLink(tx.hash);

    // 3. Write the result back so the dashboard shows it live
    const { data: final, error: finalErr } = await supabase
      .from("evaluations")
      .update({
        certificate_status: "Issued",
        token_id: tokenId,
        tx_hash: tx.hash,
        verification_link: verificationLink,
      })
      .eq("id", evaluation.id)
      .select();
    if (finalErr) return res.status(500).json({ error: finalErr.message });

    res.json({ success: true, evaluation: final[0] });
  } catch (mintErr) {
    console.error("Evaluation minting failed:", mintErr.message);
    res.status(500).json({ error: `Evaluation saved, but minting failed: ${mintErr.message}` });
  }
});

// --- Resource Person routes (Certificate of Appreciation) ---

const RESOURCE_PERSON_ROLES = ["Resource Person", "Chief Resource Person", "Convener"];
const SALUTATIONS = ["Dr.", "Prof.", "Mr.", "Ms.", "Mrs."];

// List all resource person certificates
app.get("/api/resource-persons", async (req, res) => {
  const { data, error } = await supabase
    .from("resource_persons")
    .select("*")
    .order("created_at", { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Save a resource person AND mint their appreciation certificate in one
// action -- same one-click flow as Phase 2 evaluations.
app.post("/api/resource-persons", async (req, res) => {
  const {
    salutation, name, email, role, programmeName, programmeTitle,
    programmeDate, programmeEndDate, audioFeedbackUrl,
  } = req.body;

  if (!name || !email || !programmeName) {
    return res.status(400).json({ error: "name, email, and programmeName are required" });
  }
  if (programmeEndDate && programmeDate && programmeEndDate < programmeDate) {
    return res.status(400).json({ error: "Programme end date cannot be before the start date" });
  }
  const section = sectionFields(req.body);
  if (section.error) return res.status(400).json({ error: section.error });

  // 1. Save the record first
  const { data: inserted, error: insertErr } = await supabase
    .from("resource_persons")
    .insert([{
      salutation: SALUTATIONS.includes(salutation) ? salutation : null,
      name,
      email,
      role: RESOURCE_PERSON_ROLES.includes(role) ? role : "Resource Person",
      programme_name: programmeName,
      programme_title: programmeTitle || null,
      programme_date: programmeDate || null,
      programme_end_date: programmeEndDate || null,
      audio_feedback_url: audioFeedbackUrl || "",
      wallet_address: getPlatformWalletAddress(),
      ...section.fields,
    }])
    .select();
  if (insertErr) return res.status(500).json({ error: insertErr.message });
  const record = inserted[0];

  // 2. Mint automatically. The deployed contract only has PARTICIPATION and
  // EVALUATION kinds; appreciation certificates use PARTICIPATION (ungraded).
  try {
    const contractInstance = getContract();
    const fullName = [record.salutation, record.name].filter(Boolean).join(" ");
    const tx = await contractInstance.issueCertificate(
      record.wallet_address,
      0, // CertKind.PARTICIPATION
      fullName,
      `${record.role}: ${record.programme_name}`,
      ""
    );
    const receipt = await tx.wait();

    const parsedLogs = receipt.logs.map((log) => {
      try { return contractInstance.interface.parseLog(log); } catch { return null; }
    });
    const event = parsedLogs.find((e) => e && e.name === "CertificateIssued");
    const tokenId = event ? event.args.tokenId.toString() : null;
    const verificationLink = buildVerificationLink(tx.hash);

    // 3. Write the result back so the dashboard shows it live
    const { data: final, error: finalErr } = await supabase
      .from("resource_persons")
      .update({
        certificate_status: "Issued",
        token_id: tokenId,
        tx_hash: tx.hash,
        verification_link: verificationLink,
      })
      .eq("id", record.id)
      .select();
    if (finalErr) return res.status(500).json({ error: finalErr.message });

    res.json({ success: true, resourcePerson: final[0] });
  } catch (mintErr) {
    console.error("Resource person minting failed:", mintErr.message);
    res.status(500).json({ error: `Saved, but minting failed: ${mintErr.message}` });
  }
});

// --- Team routes (Certificate of Merit / Certificate of Internship) ---
// Issued to Kalachain team members and interns. Saved and minted in one action,
// like resource persons; a failed mint can be retried from the dashboard.

const TEAM_TYPES = ["merit", "internship"];
const TEAM_TITLES = { merit: "Certificate of Merit", internship: "Certificate of Internship" };
const PRONOUNS = ["her", "his", "their"];
// Team certificates being minted right now (same role as mintingParticipants).
const mintingTeam = new Set();

app.get("/api/team-certificates", async (req, res) => {
  const { data, error } = await supabase
    .from("team_certificates")
    .select("*")
    .order("created_at", { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data.map((r) => ({ ...r, minting: mintingTeam.has(String(r.id)) })));
});

async function withTeamMintLock(id, res, fn) {
  const key = String(id);
  if (mintingTeam.has(key)) {
    return res.status(409).json({ error: "This certificate is already being minted. Please wait a moment." });
  }
  mintingTeam.add(key);
  try {
    await fn();
  } finally {
    mintingTeam.delete(key);
  }
}

// Mints one team certificate and writes the result back. Throws on failure.
async function mintTeamCertificate(record) {
  const contractInstance = getContract();
  const fullName = [record.salutation, record.name].filter(Boolean).join(" ");
  const tx = await contractInstance.issueCertificate(
    getPlatformWalletAddress(),
    0, // CertKind.PARTICIPATION (the contract has no separate team kind)
    fullName,
    `${TEAM_TITLES[record.certificate_type] || TEAM_TITLES.merit}: ${record.designation}`,
    ""
  );
  const receipt = await tx.wait();
  const event = receipt.logs
    .map((log) => { try { return contractInstance.interface.parseLog(log); } catch { return null; } })
    .find((e) => e && e.name === "CertificateIssued");
  const { data, error } = await supabase
    .from("team_certificates")
    .update({
      certificate_status: "Issued",
      token_id: event ? event.args.tokenId.toString() : null,
      tx_hash: tx.hash,
      verification_link: buildVerificationLink(tx.hash),
    })
    .eq("id", record.id)
    .select();
  if (error) throw new Error(`Minted (tx ${tx.hash}) but saving the result failed: ${error.message}`);
  return data[0];
}

app.post("/api/team-certificates", async (req, res) => {
  const {
    certificateType, salutation, name, email, designation, pronoun, contribution,
    issueDate, internshipStart, internshipEnd,
  } = req.body;
  const text = (v) => String(v ?? "").trim();
  const type = TEAM_TYPES.includes(certificateType) ? certificateType : "merit";

  if (!text(name) || !text(email) || !text(designation) || !text(contribution)) {
    return res.status(400).json({ error: "name, email, designation, and contribution are required" });
  }
  if (type === "internship" && internshipStart && internshipEnd && internshipEnd < internshipStart) {
    return res.status(400).json({ error: "Internship end date cannot be before the start date" });
  }

  const { data: inserted, error: insertErr } = await supabase
    .from("team_certificates")
    .insert([{
      certificate_type: type,
      salutation: SALUTATIONS.includes(salutation) ? salutation : null,
      name: text(name),
      email: text(email),
      designation: text(designation),
      pronoun: PRONOUNS.includes(pronoun) ? pronoun : "their",
      contribution: text(contribution).replace(/[.\s]+$/, ""),
      issue_date: issueDate || new Date().toISOString().slice(0, 10),
      internship_start: type === "internship" ? (internshipStart || null) : null,
      internship_end: type === "internship" ? (internshipEnd || null) : null,
      wallet_address: getPlatformWalletAddress(),
    }])
    .select();
  if (insertErr) return res.status(500).json({ error: insertErr.message });
  const record = inserted[0];

  await withTeamMintLock(record.id, res, async () => {
    try {
      res.json({ success: true, teamCertificate: await mintTeamCertificate(record) });
    } catch (mintErr) {
      console.error("Team certificate minting failed:", mintErr.message);
      res.status(500).json({ error: `Saved, but minting failed: ${mintErr.message}` });
    }
  });
});

// Retry a team certificate whose mint failed.
app.post("/api/team-certificates/:id/mint", async (req, res) => {
  await withTeamMintLock(req.params.id, res, async () => {
    const { data: record, error } = await supabase
      .from("team_certificates")
      .select("*")
      .eq("id", req.params.id)
      .single();
    if (error) return res.status(500).json({ error: error.message });
    if (record.certificate_status === "Issued") {
      return res.status(409).json({ error: "This certificate has already been issued." });
    }
    try {
      res.json({ success: true, teamCertificate: await mintTeamCertificate(record) });
    } catch (mintErr) {
      console.error("Team certificate minting failed:", mintErr.message);
      res.status(500).json({ error: `Minting failed: ${mintErr.message}` });
    }
  });
});

// --- Prizes routes (First / Second / Third Prize, Participation) ---
// Hosted by a university/college (its logo and signature come from the shared
// fine_arts_branding table) and issued by Kalachain. Saved and minted in one
// action like team certificates; a failed mint can be retried.

const PRIZES = ["first", "second", "third", "participation"];
const PRIZE_TITLES = { first: "First Prize", second: "Second Prize", third: "Third Prize", participation: "Participation" };
const mintingPrizes = new Set();

app.get("/api/prize-certificates", async (req, res) => {
  const { data, error } = await supabase
    .from("prize_certificates")
    .select("*")
    .order("created_at", { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data.map((r) => ({ ...r, minting: mintingPrizes.has(String(r.id)) })));
});

async function withPrizeMintLock(id, res, fn) {
  const key = String(id);
  if (mintingPrizes.has(key)) {
    return res.status(409).json({ error: "This certificate is already being minted. Please wait a moment." });
  }
  mintingPrizes.add(key);
  try {
    await fn();
  } finally {
    mintingPrizes.delete(key);
  }
}

async function mintPrizeCertificate(record) {
  const contractInstance = getContract();
  const tx = await contractInstance.issueCertificate(
    getPlatformWalletAddress(),
    0, // CertKind.PARTICIPATION (the contract has no separate prize kind)
    record.name,
    `${PRIZE_TITLES[record.prize] || "Participation"}: ${record.event_name}`,
    ""
  );
  const receipt = await tx.wait();
  const event = receipt.logs
    .map((log) => { try { return contractInstance.interface.parseLog(log); } catch { return null; } })
    .find((e) => e && e.name === "CertificateIssued");
  const { data, error } = await supabase
    .from("prize_certificates")
    .update({
      certificate_status: "Issued",
      token_id: event ? event.args.tokenId.toString() : null,
      tx_hash: tx.hash,
      verification_link: buildVerificationLink(tx.hash),
    })
    .eq("id", record.id)
    .select();
  if (error) throw new Error(`Minted (tx ${tx.hash}) but saving the result failed: ${error.message}`);
  return data[0];
}

app.post("/api/prize-certificates", async (req, res) => {
  const { hostUniversity, venue, eventName, name, email, eventDate, eventEndDate, prize, audioFeedbackUrl } = req.body;
  const text = (v) => String(v ?? "").trim();
  if (!text(hostUniversity) || !text(eventName) || !text(name) || !text(email)) {
    return res.status(400).json({ error: "Host University, event name, name, and email are required" });
  }
  if (!PRIZES.includes(prize)) {
    return res.status(400).json({ error: "Prize must be First, Second, Third, or Participation" });
  }
  if (eventDate && eventEndDate && eventEndDate < eventDate) {
    return res.status(400).json({ error: "Event end date cannot be before the start date" });
  }
  const audio = text(audioFeedbackUrl);
  if (audio && !/^https?:\/\//i.test(audio)) {
    return res.status(400).json({ error: "Voice Note URL must start with http:// or https://" });
  }

  const { data: inserted, error: insertErr } = await supabase
    .from("prize_certificates")
    .insert([{
      host_university: text(hostUniversity),
      venue: text(venue) || null,
      event_name: text(eventName),
      name: text(name),
      email: text(email),
      event_date: eventDate || null,
      event_end_date: eventEndDate || null,
      prize,
      audio_feedback_url: audio,
      wallet_address: getPlatformWalletAddress(),
    }])
    .select();
  if (insertErr) return res.status(500).json({ error: insertErr.message });
  const record = inserted[0];

  await withPrizeMintLock(record.id, res, async () => {
    try {
      res.json({ success: true, prizeCertificate: await mintPrizeCertificate(record) });
    } catch (mintErr) {
      console.error("Prize certificate minting failed:", mintErr.message);
      res.status(500).json({ error: `Saved, but minting failed: ${mintErr.message}` });
    }
  });
});

app.post("/api/prize-certificates/:id/mint", async (req, res) => {
  await withPrizeMintLock(req.params.id, res, async () => {
    const { data: record, error } = await supabase
      .from("prize_certificates")
      .select("*")
      .eq("id", req.params.id)
      .single();
    if (error) return res.status(500).json({ error: error.message });
    if (record.certificate_status === "Issued") {
      return res.status(409).json({ error: "This certificate has already been issued." });
    }
    try {
      res.json({ success: true, prizeCertificate: await mintPrizeCertificate(record) });
    } catch (mintErr) {
      console.error("Prize certificate minting failed:", mintErr.message);
      res.status(500).json({ error: `Minting failed: ${mintErr.message}` });
    }
  });
});

// Bulk-add participants from an uploaded Excel file. Every row is inserted
// as approval_status = "Pending" -- deliberately NOT auto-approved. Uploading
// a spreadsheet only gets people INTO the system; an admin still has to
// click Approve on each one (which is what actually triggers minting), same
// as manually-added participants. This keeps "who gets a certificate" a
// human decision either way.
app.post("/api/participants/bulk-upload", upload.single("file"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No file uploaded." });
  }

  let rows;
  try {
    const workbook = XLSX.read(req.file.buffer, { type: "buffer" });
    const firstSheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[firstSheetName];
    rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });
  } catch (err) {
    return res.status(400).json({ error: `Could not read the Excel file: ${err.message}` });
  }

  if (!rows.length) {
    return res.status(400).json({ error: "The spreadsheet appears to be empty." });
  }

  // Column names are matched case-insensitively and allow a couple of
  // common variants, so a slightly different header wording (e.g. "Wallet"
  // vs "Wallet Address") still works without the upload failing outright.
  function getField(row, ...candidates) {
    const keys = Object.keys(row);
    for (const candidate of candidates) {
      const match = keys.find((k) => k.trim().toLowerCase() === candidate.toLowerCase());
      if (match && String(row[match]).trim() !== "") return String(row[match]).trim();
    }
    return "";
  }

  const toInsert = [];
  const skipped = [];

  rows.forEach((row, i) => {
    const name = getField(row, "Name", "Full Name", "Participant Name");
    const email = getField(row, "Email", "Email Address");
    const workshopName = getField(row, "Workshop Name", "Workshop", "Event Name");
    const chiefResourcePerson = getField(row, "Chief Resource Person");
    const workshopBy = chiefResourcePerson || getField(row, "Resource Person", "Workshop By", "Instructor", "Host");
    const workshopByLabel = chiefResourcePerson
      ? "Chief Resource Person"
      : getField(row, "Resource Person Type", "Workshop By Label", "Workshop By Type");
    const workshopDate = getField(row, "Workshop Date", "Date");
    const collaboratingInstitution = getField(row, "Collaborating Institution", "Collaborating University", "Institution", "University");

    if (!name || !email || !workshopName || !workshopBy) {
      skipped.push({ row: i + 2, reason: "Missing required field(s): Name, Email, Workshop Name, or Resource Person" });
      return;
    }

    toInsert.push({
      name,
      email,
      wallet_address: getPlatformWalletAddress(),
      workshop_name: workshopName,
      workshop_by: workshopBy,
      workshop_by_label: workshopByLabel === "Chief Resource Person" ? "Chief Resource Person" : "Resource Person",
      workshop_date: workshopDate || null,
      collaborating_institution: collaboratingInstitution || null,
      // approval_status and certificate_status default to Pending/NotIssued
      // via the table's own column defaults -- not set here on purpose.
    });
  });

  if (!toInsert.length) {
    return res.status(400).json({
      error: "No valid rows found. Make sure your spreadsheet has Name, Email, Workshop Name, and Resource Person columns.",
      skipped,
    });
  }

  const { data, error } = await supabase.from("participants").insert(toInsert).select();
  if (error) return res.status(500).json({ error: error.message });

  res.json({
    success: true,
    addedCount: data.length,
    skippedCount: skipped.length,
    skipped,
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Dashboard demo running at http://localhost:${PORT}`);
  try {
    console.log(`Contract: ${deployment.address} (${deployment.network})`);
    console.log(`Minting wallet: ${getPlatformWalletAddress()}`);
  } catch (err) {
    console.error(`Wallet not configured: ${err.message}`);
  }
});

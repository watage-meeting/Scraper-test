import "dotenv/config";
import { createClient } from "@supabase/supabase-js";
import sharp from "sharp";
import * as https from "https";
import * as http from "http";

const SUPABASE_URL = process.env.SUPABASE_URL ?? "";
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY ?? "";
const LOGO_BUCKET = "gym-logos";
const USER_AGENT = "SpotFit/1.0 logo-migrator";

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error("❌ SUPABASE_URL / SUPABASE_SERVICE_KEY が必要です");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

function isHotlink(url: string | null): boolean {
  if (!url) return false;
  if (!/^https?:\/\//i.test(url)) return false;
  return !url.includes("/storage/v1/object/public/");
}

async function download(url: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const client = url.startsWith("https") ? https : http;
    client
      .get(
        url,
        { headers: { "User-Agent": USER_AGENT, Accept: "image/*,*/*;q=0.8" } },
        (res) => {
          if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
            resolve(null);
            return;
          }
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve(Buffer.concat(chunks)));
        }
      )
      .on("error", () => resolve(null));
  });
}

async function uploadAsJpg(id: number, src: string): Promise<string | null> {
  const bin = await download(src);
  if (!bin) return null;
  try {
    const jpg = await sharp(bin)
      .resize(400, 400, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();
    const path = `migrated/${id}.jpg`;
    const { error } = await supabase.storage
      .from(LOGO_BUCKET)
      .upload(path, jpg, { contentType: "image/jpeg", upsert: true });
    if (error) return null;
    const { data } = supabase.storage.from(LOGO_BUCKET).getPublicUrl(path);
    return data.publicUrl;
  } catch {
    return null;
  }
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const limitArg = process.argv.find((a) => a.startsWith("--limit="));
  const limit = limitArg ? Math.max(1, Number(limitArg.split("=")[1])) : 300;

  const { data, error } = await supabase
    .from("gyms")
    .select("id, name, logo_image_url")
    .order("id", { ascending: true })
    .limit(5000);
  if (error) throw error;

  const candidates = (data ?? []).filter((r) => isHotlink(r.logo_image_url)).slice(0, limit);
  console.log(`hotlink candidates: ${candidates.length} (limit=${limit})`);
  if (dryRun) {
    for (const r of candidates.slice(0, 20)) {
      console.log(`- id=${r.id} ${r.name ?? ""} :: ${r.logo_image_url}`);
    }
    return;
  }

  let ok = 0;
  let nulled = 0;
  for (const row of candidates) {
    const src = row.logo_image_url as string;
    const uploaded = await uploadAsJpg(row.id, src);
    if (uploaded) {
      const { error: upErr } = await supabase
        .from("gyms")
        .update({ logo_image_url: uploaded })
        .eq("id", row.id);
      if (!upErr) ok++;
      else {
        const { error: nullErr } = await supabase
          .from("gyms")
          .update({ logo_image_url: null })
          .eq("id", row.id);
        if (!nullErr) nulled++;
      }
    } else {
      const { error: nullErr } = await supabase
        .from("gyms")
        .update({ logo_image_url: null })
        .eq("id", row.id);
      if (!nullErr) nulled++;
    }
    process.stdout.write(`\rprocessed=${ok + nulled}/${candidates.length} ok=${ok} nulled=${nulled}`);
  }
  console.log("\nfinished");
}

main().catch((e) => {
  console.error("❌ failed", e);
  process.exit(1);
});


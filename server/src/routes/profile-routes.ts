import { networkValues, presetExists, profileNetworkError } from '../profile-network.js';
import { diagnostic } from '../diagnostics.js';
import { uiMessage } from '../messages.js';
import { exportManifest, parseManifest, checkManifestProfile, type ManifestIssue } from '../profile-manifest.js';
import { getSecretBox, sealEnv } from '../secrets.js';
import type { Express } from 'express';
import { transaction } from '../db.js';
import type { ServerContext } from '../server-context.js';
import { allowedProfileIds } from '../teams.js';
import { matchesSelector, parseProfileSelector } from '../profile-selector.js';
import { recordAuditEvent } from '../audit.js';
import { ApiError, parseProfile, profileJson, route } from '../http-common.js';

export function registerProfileRoutes(app: Express, context: ServerContext): void {
  const { pool, config, requireAuth, requireAdmin, current } = context;

  app.get('/api/admin/launch-settings', requireAuth, requireAdmin, route(async (_req, res) => {
    const { rows } = await pool.query('SELECT allow_launch_overrides FROM launch_settings WHERE id=true');
    res.json({ allowLaunchOverrides: rows[0]?.allow_launch_overrides === true });
  }));
  app.patch('/api/admin/launch-settings', requireAuth, requireAdmin, route(async (req, res) => {
    const body = req.body;
    if (!body || typeof body.allowLaunchOverrides !== 'boolean' || Object.keys(body).some(key => key !== 'allowLaunchOverrides')) {
      throw new ApiError(400, 'invalid_launch_settings', uiMessage('ui.263b42a58a10', {}, 'en'));
    }
    const { rows } = await pool.query('UPDATE launch_settings SET allow_launch_overrides=$1 WHERE id=true RETURNING allow_launch_overrides', [body.allowLaunchOverrides]);
    res.json({ allowLaunchOverrides: rows[0]!.allow_launch_overrides === true });
  }));
  app.get('/api/profiles', requireAuth, route(async (req, res) => {
    const { rows } = await pool.query(`SELECT p.*,COALESCE(p.allow_launch_overrides,s.allow_launch_overrides) AS launch_overrides_allowed FROM profiles p CROSS JOIN launch_settings s WHERE p.enabled=true AND p.removed_at IS NULL ORDER BY p.name`);
    const allowed = await allowedProfileIds(pool, current(res).user);
    // Same filter as the "profile" selector of POST /api/sessions and /api/queue, e.g. ?android=14&deviceType=tv.
    const query = Object.fromEntries(Object.entries(req.query).filter(([key, value]) => ['android', 'api', 'deviceType', 'form', 'flavor', 'abi'].includes(key) && typeof value === 'string'));
    const selector = Object.keys(query).length ? parseProfileSelector(query) : null;
    res.json({ profiles: rows.filter(row => (!allowed || allowed.includes(String(row.id))) && (!selector || matchesSelector(row, selector))).map(row => profileJson(row)) });
  }));
  app.get('/api/admin/profiles', requireAuth, requireAdmin, route(async (_req, res) => {
    const { rows } = await pool.query(`SELECT p.*,COALESCE(p.allow_launch_overrides,s.allow_launch_overrides) AS launch_overrides_allowed FROM profiles p CROSS JOIN launch_settings s WHERE p.removed_at IS NULL AND p.id NOT LIKE 'device-%' ORDER BY p.name`);
    res.json({ profiles: rows.map(row => profileJson(row, true)) });
  }));
  app.post('/api/admin/profiles', requireAuth, requireAdmin, route(async (req, res) => {
    const p = parseProfile(req.body || {});
    const sealedEnv = await sealEnv(await getSecretBox(pool, context.config.secretsKey), p.containerEnv);
    try {
      const { rows } = await pool.query(
        `INSERT INTO profiles(id,name,android_version,image,cpu,memory_mb,guest_memory_mb,guest_cores,disk_gb,emulator_params,api_level,abi,device_model,resolution,image_flavor,device_type,image_tag,recommended,container_env,disk_max_gb,sdcard_gb,sdcard_max_gb,docker_options,allow_launch_overrides,default_proxy_only,default_proxy_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26) RETURNING *`,
        [p.id, p.name, p.androidVersion, p.image, p.cpu, p.memoryMb, p.guestMemoryMb, p.guestCores, p.diskGb, p.emulatorParams, p.apiLevel, p.abi, p.deviceModel, p.resolution, p.imageFlavor, p.deviceType, p.imageTag, p.recommended, sealedEnv, p.diskMaxGb, p.sdcardGb, p.sdcardMaxGb, p.dockerOptions, p.allowLaunchOverrides, ...networkValues(p.defaultNetwork)],
      );
      res.status(201).json({ profile: profileJson(rows[0], true) });
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw new ApiError(409, 'profile_exists', uiMessage('ui.8eb3aeb82264', {}, 'en'));
      profileNetworkError(error);
    }
  }));
  app.patch('/api/admin/profiles/:id', requireAuth, requireAdmin, route(async (req, res) => {
    const existing = await pool.query('SELECT * FROM profiles WHERE id=$1 AND removed_at IS NULL', [req.params.id]);
    if (!existing.rows[0]) throw new ApiError(404, 'not_found', uiMessage('ui.999930725d06', {}, 'en'));
    const old = profileJson(existing.rows[0], true);
    const p = parseProfile({ ...old, ...req.body, id: req.params.id }, { allowKeepEnv: true });
    let sealedEnv: Record<string, string>;
    try { sealedEnv = await sealEnv(await getSecretBox(pool, context.config.secretsKey), p.containerEnv, existing.rows[0].container_env); }
    catch { throw new ApiError(400, 'invalid_profile', uiMessage('ui.d0bc4c437233', {}, 'en')); }
    const enabled = req.body?.enabled == null ? old.enabled : req.body.enabled === true;
    const { rows } = await pool.query(
      `UPDATE profiles SET name=$2,android_version=$3,image=$4,cpu=$5,memory_mb=$6,guest_memory_mb=$7,guest_cores=$8,disk_gb=$9,emulator_params=$10,api_level=$11,abi=$12,device_model=$13,resolution=$14,image_flavor=$15,device_type=$16,image_tag=$17,recommended=$18,container_env=$19,disk_max_gb=$20,sdcard_gb=$21,sdcard_max_gb=$22,docker_options=$23,allow_launch_overrides=$24,enabled=$25,
       default_proxy_only=CASE WHEN $28 THEN $26 ELSE default_proxy_only END,default_proxy_id=CASE WHEN $28 THEN $27 ELSE default_proxy_id END
       WHERE id=$1 AND removed_at IS NULL RETURNING *`,
      [p.id, p.name, p.androidVersion, p.image, p.cpu, p.memoryMb, p.guestMemoryMb, p.guestCores, p.diskGb, p.emulatorParams, p.apiLevel, p.abi, p.deviceModel, p.resolution, p.imageFlavor, p.deviceType, p.imageTag, p.recommended, sealedEnv, p.diskMaxGb, p.sdcardGb, p.sdcardMaxGb, p.dockerOptions, p.allowLaunchOverrides, enabled, ...networkValues(p.defaultNetwork), Object.hasOwn(req.body ?? {}, 'defaultNetwork')],
    ).catch(profileNetworkError);
    if (!rows[0]) throw new ApiError(404, 'not_found', uiMessage('ui.999930725d06', {}, 'en'));
    res.json({ profile: profileJson(rows[0], true) });
  }));
  // Profiles as a manifest (variable values are never exported) and import from one: preview first, then apply.
  app.get('/api/admin/profiles/export', requireAuth, requireAdmin, route(async (_req, res) => {
    const { rows } = await pool.query(`SELECT p.*,COALESCE(p.allow_launch_overrides,s.allow_launch_overrides) AS launch_overrides_allowed FROM profiles p CROSS JOIN launch_settings s WHERE p.removed_at IS NULL AND p.id NOT LIKE 'device-%' ORDER BY p.name`);
    res.json(exportManifest(rows));
  }));
  app.post('/api/admin/profiles/import', requireAuth, requireAdmin, route(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const apply = body.apply === true, update = body.update === true;
    const { profiles: items, issues: topIssues } = parseManifest(body.manifest);
    const box = await getSecretBox(pool, config.secretsKey);
    const results: Array<{ id: string; name: string; action: 'create' | 'update' | 'skip' | 'invalid'; issues: ManifestIssue[]; warnings: string[] }> = [];
    const plan: Array<{ action: 'create' | 'update'; parsed: ReturnType<typeof parseProfile>; networkSpecified: boolean; existing?: Record<string, unknown> }> = [];
    const seen = new Set<string>();
    for (const item of items) {
      const id = typeof item.input.id === 'string' ? item.input.id : '';
      const result = { id, name: typeof item.input.name === 'string' ? item.input.name : '', action: 'invalid' as 'create' | 'update' | 'skip' | 'invalid', issues: [...item.issues], warnings: [...item.warnings] };
      results.push(result);
      if (id && seen.has(id)) result.issues.push({ path: `$.profiles[${item.index}].id`, message: diagnostic('admin-routes.b811119fe6') });
      seen.add(id);
      const existing = id ? (await pool.query('SELECT * FROM profiles WHERE id=$1 AND removed_at IS NULL', [id])).rows[0] : undefined;
      if (existing && !update) { result.action = 'skip'; result.warnings.push(uiMessage('manifest.profileExists', {}, 'en')); continue; }
      const checked = checkManifestProfile(item, Boolean(existing));
      if (checked.issue) result.issues.push(checked.issue);
      if (checked.parsed && !(await presetExists(pool, checked.parsed.defaultNetwork))) {
        result.issues.push({ path: `$.profiles[${item.index}].defaultNetwork`, message: uiMessage('androidProxy.missing', {}, 'en') });
      }
      if (checked.parsed && existing) {
        const stored = (existing.container_env && typeof existing.container_env === 'object' ? existing.container_env : {}) as Record<string, unknown>;
        for (const [name, value] of Object.entries(checked.parsed.containerEnv)) if (value === null && typeof stored[name] !== 'string') result.issues.push({ path: `$.profiles[${item.index}].container.env.${name}`, message: diagnostic('admin-routes.03eba5c58d') });
      }
      if (!result.issues.length && checked.parsed) { result.action = existing ? 'update' : 'create'; plan.push({ action: result.action, parsed: checked.parsed, networkSpecified: item.input.defaultNetwork !== undefined, existing }); }
    }
    const blocked = topIssues.length > 0 || results.some(item => item.issues.length > 0);
    if (!apply || blocked) { res.json({ applied: false, issues: topIssues, results }); return; }
    await transaction(pool, async client => {
      for (const { action, parsed: p, networkSpecified, existing } of plan) {
        const sealed = await sealEnv(box, p.containerEnv, existing ? (existing.container_env as Record<string, unknown>) : {});
        const values = [p.id, p.name, p.androidVersion, p.image, p.cpu, p.memoryMb, p.guestMemoryMb, p.guestCores, p.diskGb, p.emulatorParams, p.apiLevel, p.abi, p.deviceModel, p.resolution, p.imageFlavor, p.deviceType, p.imageTag, p.recommended, sealed, p.diskMaxGb, p.sdcardGb, p.sdcardMaxGb, p.dockerOptions, p.allowLaunchOverrides, ...networkValues(p.defaultNetwork)];
        if (action === 'create') {
          // Imported profiles remain disabled until an administrator enables them.
          await client.query(
            `INSERT INTO profiles(id,name,android_version,image,cpu,memory_mb,guest_memory_mb,guest_cores,disk_gb,emulator_params,api_level,abi,device_model,resolution,image_flavor,device_type,image_tag,recommended,container_env,disk_max_gb,sdcard_gb,sdcard_max_gb,docker_options,allow_launch_overrides,default_proxy_only,default_proxy_id,enabled)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,false)`, values);
        } else {
          await client.query(
            `UPDATE profiles SET name=$2,android_version=$3,image=$4,cpu=$5,memory_mb=$6,guest_memory_mb=$7,guest_cores=$8,disk_gb=$9,emulator_params=$10,api_level=$11,abi=$12,device_model=$13,resolution=$14,image_flavor=$15,device_type=$16,image_tag=$17,recommended=$18,container_env=$19,disk_max_gb=$20,sdcard_gb=$21,sdcard_max_gb=$22,docker_options=$23,allow_launch_overrides=$24,
             default_proxy_only=CASE WHEN $27 THEN $25 ELSE default_proxy_only END,default_proxy_id=CASE WHEN $27 THEN $26 ELSE default_proxy_id END
             WHERE id=$1`, [...values, networkSpecified]);
        }
      }
    }).catch(profileNetworkError);
    // One audit entry per profile: the manifest itself (which may contain secrets) is never logged.
    for (const item of plan) await recordAuditEvent(pool, { action: item.action === 'create' ? 'profile.imported' : 'profile.updated_by_import', actor: current(res).user, targetType: 'profile', targetId: item.parsed.id }).catch(() => {});
    res.json({ applied: true, issues: [], results });
  }));
  app.delete('/api/admin/profiles/:id', requireAuth, requireAdmin, route(async (req, res) => {
    const result = await pool.query('UPDATE profiles SET enabled=false WHERE id=$1 AND removed_at IS NULL RETURNING id', [req.params.id]);
    if (!result.rowCount) throw new ApiError(404, 'not_found', uiMessage('ui.999930725d06', {}, 'en'));
    res.json({ ok: true });
  }));

  app.delete('/api/admin/profiles/:id/permanent', requireAuth, requireAdmin, route(async (req, res) => {
    const profileId = req.params.id!;
    await transaction(pool, async client => {
      // Launch and queue creation take FOR SHARE on this row. Whichever commits first
      // either reserves use of the profile or makes it unavailable to the next request.
      const profile = await client.query(
        "SELECT id FROM profiles WHERE id=$1 AND removed_at IS NULL AND id NOT LIKE 'device-%' FOR UPDATE", [profileId]);
      if (!profile.rowCount) throw new ApiError(404, 'not_found', uiMessage('ui.999930725d06', {}, 'en'));
      const active = await client.query(
        `SELECT 1 FROM sessions s WHERE s.profile_id=$1 AND
          (s.state IN ('starting','running','stopping') OR EXISTS
            (SELECT 1 FROM host_slots hs WHERE hs.session_id=s.id)) LIMIT 1`, [profileId]);
      const queued = await client.query(
        `SELECT 1 FROM queue_entries WHERE profile_id=$1 AND
          (state='waiting' OR (state='assigned' AND resolved_at IS NULL)) LIMIT 1`, [profileId]);
      if (active.rowCount || queued.rowCount) throw new ApiError(409, 'profile_in_use',
        uiMessage('ui.fb04ee6b8f6d', {}, 'en'));
      const linked = await client.query('SELECT 1 FROM virtual_devices WHERE profile_id=$1 LIMIT 1', [profileId]);
      if (linked.rowCount) throw new ApiError(409, 'profile_in_use', uiMessage('vd.profileLinked', {}, 'en'), 'virtual_device');
      await client.query('UPDATE profiles SET removed_at=now(),enabled=false,recommended=false WHERE id=$1', [profileId]);
    });
    res.json({ ok: true });
  }));
}

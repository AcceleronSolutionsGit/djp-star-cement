/**
 * Fix Existing Over-Capacity Sales Plans
 *
 * Repairs existing `sales_plans` / `sales_plan_details` rows generated while the
 * uncapped overflow fallback was active (e.g. ASM plans with 308+ mixed dealers
 * or 8/day instead of `daily_visit_capacity_asm = 4`, RSM with 8/day instead of 2).
 *
 * Behavior:
 * - Reads role capacities from `business_rules` (`daily_visit_capacity`,
 *   `daily_visit_capacity_asm`, `daily_visit_capacity_rsm`, `monthly_visit_capacity_zh`).
 * - Scans every plan (filterable via `--month=YYYY-MM` and `--cycle=C1|C2`).
 * - Skips plans that already fit within `workingDays * dailyCap` and `<= dailyCap` per day.
 * - For untouched `PENDING_ROLLOUT` / `DRAFT` plans with targets in `dealer_visit_targets`,
 *   regenerates cleanly via `AutoPlanGenerator` (preserving status and routing) so
 *   mixed `DEALER > NON STAR > RSAR` priority targets fit role capacity cleanly.
 * - For `SUBMITTED` / `APPROVED` / `RECTIFY` plans or plans with manual edits, re-schedules
 *   existing `sales_plan_details` through `clusterAndScheduleHeuristicRoutes()` up to
 *   `dailyCap` (prioritizing manual visits, then `DEALER > NON STAR > RSAR`), preserving
 *   `sales_plans` status and approvals.
 *
 * Usage:
 *   node src/scripts/fix-existing-plans-capacity.js              # dry run (no DB writes)
 *   node src/scripts/fix-existing-plans-capacity.js --apply      # apply fixes to DB
 *   node src/scripts/fix-existing-plans-capacity.js --month=2026-10 --cycle=C1 --apply
 */

import { dbAll, dbGet, dbRun, pool } from '../config/database.js';
import { AutoPlanGenerator } from '../engines/autoPlanGenerator.js';
import { getWorkingDays } from '../engines/pjp/calendar.engine.js';
import { clusterAndScheduleHeuristicRoutes } from '../engines/heuristicRouting.engine.js';
import { stampPlanRoutingForPeriod } from '../services/planRouting.service.js';

function parseArgs(argv) {
  const args = { apply: false, month: null, cycle: null };
  for (const a of argv) {
    if (a === '--apply') args.apply = true;
    else if (a.startsWith('--month=')) args.month = a.slice(8).trim();
    else if (a.startsWith('--cycle=')) args.cycle = a.slice(8).trim().toUpperCase();
  }
  return args;
}

function resolveRoleCap(role, rules) {
  const r = String(role || 'SO').toUpperCase();
  if (r === 'ASM') return Math.min(rules.asmCapacity, 8);
  if (r === 'RSM') return Math.min(rules.rsmCapacity, 8);
  if (r === 'ZH')  return Math.min(Math.max(1, Math.ceil(rules.zhMonthlyCapacity / 12)), 8);
  return Math.min(rules.soCapacity, 8);
}

function resolveCanonicalDealerType(row) {
  const sap = String(row.dealer_sap_code || row.md_sap_code || '').trim().toUpperCase();
  const sfa = String(row.md_sfa_code || '').trim().toUpperCase();
  const raw = String(row.md_dealer_type || row.dealer_type || '').trim().toUpperCase();
  if (sap.startsWith('100')) return 'DEALER';
  if (['PROSPECTIVE', 'PROSPECT', 'NON STAR', 'NON-STAR', 'NON_STAR'].includes(raw) || sap.startsWith('NS') || sfa.startsWith('NS')) {
    return 'NON STAR';
  }
  if (raw === 'RSAR' || raw.includes('SUB') || raw === 'RSSD' || sap.startsWith('150') || sfa.startsWith('SD')) {
    return 'RSAR';
  }
  return raw === 'DEALER' ? 'DEALER' : (raw || 'DEALER');
}

async function loadAllCoordinatesMap() {
  const map = new Map();
  try {
    const rows = await dbAll(
      `SELECT sfa_code, dns_customer_code, latitude, longitude, route_name,
              has_coordinates, customer_name, address, pin
       FROM master_customer_coordinates`
    );
    for (const r of rows) {
      const val = {
        lat: parseFloat(r.latitude) || 0,
        lng: parseFloat(r.longitude) || 0,
        routeName: r.route_name || '',
        hasCoordinates: Boolean(r.has_coordinates),
        customerName: r.customer_name || '',
        address: r.address || '',
        pin: r.pin || ''
      };
      if (r.sfa_code) map.set(String(r.sfa_code).trim().toUpperCase(), val);
      if (r.dns_customer_code) map.set(String(r.dns_customer_code).trim().toUpperCase(), val);
    }
  } catch (e) {
    console.warn('[fix-existing-plans-capacity] Coordinates preload skipped:', e.message);
  }
  return map;
}

function buildCycleVisitItems(targets, cycleCode) {
  const items = [];
  let half = 0;
  for (const d of targets) {
    const f = d.required_visits;
    let cnt = 0;
    if (f >= 2) cnt = Math.floor(f / 2) + (f % 2 > 0 && cycleCode === 'C1' ? 1 : 0);
    else if (f === 1 || (f > 0 && f < 1)) {
      half++;
      if (cycleCode === 'C1' ? (half % 2 === 1) : (half % 2 === 0)) cnt = 1;
      else if (f === 1 && targets.length <= 20) cnt = 1;
      else if (f < 1 && targets.length <= 2) cnt = 1;
    }
    for (let v = 0; v < cnt; v++) {
      items.push({ ...d, dealer_code: d.sap_code || d.sfa_code || `DLR_${d.dealer_id}` });
    }
  }
  return items;
}

async function run() {
  const { apply, month, cycle } = parseArgs(process.argv.slice(2));
  const autoGen = new AutoPlanGenerator();
  const rules = await autoGen.loadRules();

  console.log('================================================================');
  console.log(`FIX EXISTING OVER-CAPACITY PLANS | Mode: ${apply ? 'APPLY' : 'DRY RUN'}`);
  console.log(`Capacities -> SO: ${rules.soCapacity}/day, ASM: ${rules.asmCapacity}/day, RSM: ${rules.rsmCapacity}/day, ZH: ${Math.max(1, Math.ceil(rules.zhMonthlyCapacity / 12))}/day`);
  if (month) console.log(`Filter period_month = ${month}`);
  if (cycle) console.log(`Filter cycle_code   = ${cycle}`);
  console.log('================================================================\n');

  const where = ['1=1'];
  const params = [];
  if (month) { where.push('sp.period_month = ?'); params.push(month); }
  if (cycle) { where.push('sp.cycle_code = ?'); params.push(cycle); }

  const plans = await dbAll(
    `SELECT sp.*,
            COUNT(spd.id) AS total_visits,
            COUNT(DISTINCT spd.dealer_sap_code) AS uniq_dealers,
            SUM(CASE WHEN spd.source IS NOT NULL AND TRIM(spd.source) != '' AND UPPER(TRIM(spd.source)) NOT IN ('AUTO', 'DJP_ENGINE', 'AUTO_PLAN', 'ENGINE', 'SYSTEM') THEN 1 ELSE 0 END) AS manual_visits
     FROM sales_plans sp
     LEFT JOIN sales_plan_details spd ON spd.plan_id = sp.id
     WHERE ${where.join(' AND ')}
     GROUP BY sp.id
     ORDER BY sp.period_month DESC, sp.cycle_code ASC, sp.emp_role ASC, sp.emp_name ASC`,
    params
  );

  const dayMaxRows = await dbAll(
    `SELECT plan_id, MAX(day_cnt) AS max_per_day
     FROM (
       SELECT plan_id, visit_date, COUNT(*) AS day_cnt
       FROM sales_plan_details
       GROUP BY plan_id, visit_date
     ) t
     GROUP BY plan_id`
  );
  const maxDayByPlan = new Map(dayMaxRows.map(r => [r.plan_id, Number(r.max_per_day || 0)]));

  // Identify over-capacity plans first
  const overPlans = [];
  let skippedOk = 0;
  for (const plan of plans) {
    const role = String(plan.emp_role || 'SO').toUpperCase();
    const cap = resolveRoleCap(role, rules);
    const cycleCode = plan.cycle_code || 'C1';
    const workingDays = getWorkingDays(plan.period_month, cycleCode, rules.cycleConfig, rules.calendarOptions);
    const maxCycleSlots = workingDays.length * cap;
    const totalVisits = Number(plan.total_visits || 0);
    const maxPerDay = maxDayByPlan.get(plan.id) || 0;

    if (totalVisits === 0 || (maxPerDay <= cap && totalVisits <= maxCycleSlots)) {
      skippedOk++;
      continue;
    }
    overPlans.push({ plan, role, cap, cycleCode, workingDays, maxCycleSlots, totalVisits, maxPerDay });
  }

  console.log(`Scanned plans : ${plans.length}`);
  console.log(`Already valid : ${skippedOk}`);
  console.log(`Over-capacity : ${overPlans.length}\n`);

  const coordsMap = apply ? await loadAllCoordinatesMap() : new Map();
  const dealerLookupRows = await dbAll('SELECT id, sap_code, sfa_code, dealer_type FROM master_dealers');
  const dealerById = new Map();
  const dealerByCode = new Map();
  for (const d of dealerLookupRows) {
    dealerById.set(d.id, d);
    if (d.sap_code) dealerByCode.set(String(d.sap_code).trim().toUpperCase(), d);
    if (d.sfa_code) dealerByCode.set(String(d.sfa_code).trim().toUpperCase(), d);
  }
  const affectedPeriods = new Set();
  const report = [];
  let regenCount = 0;
  let trimCount = 0;

  for (let idx = 0; idx < overPlans.length; idx++) {
    const { plan, role, cap, cycleCode, workingDays, totalVisits, maxPerDay } = overPlans[idx];
    const canRegenerate =
      ['PENDING_ROLLOUT', 'DRAFT'].includes(String(plan.status || '').toUpperCase()) &&
      Number(plan.manual_visits || 0) === 0;

    let targets = null;
    if (canRegenerate && !apply) {
      targets = await autoGen.fetchEmployeeTargetDealers(plan.emp_code, role, plan.period_month, cycleCode, plan.emp_name);
    } else if (canRegenerate && apply) {
      const res = await autoGen.generatePlan(plan.emp_code, plan.period_month, role, cycleCode, {
        status: plan.status,
        coordsMap
      });
      if (res?.planId) {
        regenCount++;
        const cntRow = await dbGet(
          'SELECT COUNT(DISTINCT dealer_sap_code) AS d FROM sales_plan_details WHERE plan_id = ?',
          [res.planId]
        );
        affectedPeriods.add(`${plan.period_month}|${cycleCode}`);
        report.push({
          plan_id: plan.id, role, emp_code: plan.emp_code, emp_name: plan.emp_name,
          period: `${plan.period_month} ${cycleCode}`, status: plan.status, cap_day: cap,
          before_vis: totalVisits, before_dlr: Number(plan.uniq_dealers || 0), before_maxDay: maxPerDay,
          after_vis: res.totalVisitsScheduled || 0, after_dlr: Number(cntRow?.d || 0), mode: 'REGENERATE'
        });
        console.log(`[${idx + 1}/${overPlans.length}] REGENERATE ${role} ${plan.emp_name} (${plan.period_month} ${cycleCode}): ${totalVisits} -> ${res.totalVisitsScheduled}`);
        continue;
      }
      // Fallback to in-place trim if employee was skipped by generatePlan
      targets = [];
    }

    if (canRegenerate && targets && targets.length > 0 && !apply) {
      regenCount++;
      const items = buildCycleVisitItems(targets, cycleCode);
      const sim = clusterAndScheduleHeuristicRoutes(items, workingDays, cap, coordsMap);
      const schedItems = [...sim.dayAllocations.values()].flat();
      const afterVis = schedItems.length;
      const afterDlr = new Set(schedItems.map(x => x.dealer_code)).size;
      report.push({
        plan_id: plan.id, role, emp_code: plan.emp_code, emp_name: plan.emp_name,
        period: `${plan.period_month} ${cycleCode}`, status: plan.status, cap_day: cap,
        before_vis: totalVisits, before_dlr: Number(plan.uniq_dealers || 0), before_maxDay: maxPerDay,
        after_vis: afterVis, after_dlr: afterDlr, mode: 'REGENERATE'
      });
      console.log(`[${idx + 1}/${overPlans.length}] [dry] REGENERATE ${role} ${plan.emp_name} (${plan.period_month} ${cycleCode}): ${totalVisits} -> ${afterVis} (${afterDlr} dealers)`);
      continue;
    }

    // TRIM IN PLACE: preserves APPROVED / SUBMITTED / RECTIFY status and manual edits
    trimCount++;
    const details = await dbAll(
      `SELECT *
       FROM sales_plan_details
       WHERE plan_id = ?
       ORDER BY visit_date ASC, sequence ASC, id ASC`,
      [plan.id]
    );

    const dedupDetails = [];
    const seenIds = new Set();
    for (const r of details) {
      if (seenIds.has(r.id)) continue;
      seenIds.add(r.id);
      const codeKey = r.dealer_sap_code ? String(r.dealer_sap_code).trim().toUpperCase() : '';
      const md = (r.dealer_id && dealerById.get(r.dealer_id)) || (codeKey && dealerByCode.get(codeKey)) || null;
      const enriched = {
        ...r,
        md_dealer_type: md?.dealer_type || null,
        md_sap_code: md?.sap_code || null,
        md_sfa_code: md?.sfa_code || null
      };
      const dtype = resolveCanonicalDealerType(enriched);
      const srcUpper = String(r.source || '').trim().toUpperCase();
      const isManual = srcUpper && !['AUTO', 'DJP_ENGINE', 'AUTO_PLAN', 'ENGINE', 'SYSTEM'].includes(srcUpper) ? 1 : 0;
      dedupDetails.push({
        ...r,
        dealer_type: dtype,
        sap_code: r.dealer_sap_code || md?.sap_code || null,
        sfa_code: md?.sfa_code || null,
        dealer_code: r.dealer_sap_code || md?.sap_code || md?.sfa_code || `DLR_${r.dealer_id || r.id}`,
        priority_score: isManual ? 100000 : 100
      });
    }

    const sim = clusterAndScheduleHeuristicRoutes(dedupDetails, workingDays, cap, coordsMap);
    const schedItems = [];
    for (const [vDate, arr] of sim.dayAllocations.entries()) {
      for (const item of arr) {
        schedItems.push({ ...item, scheduled_date: vDate });
      }
    }

    if (apply && schedItems.length > 0) {
      await dbRun('DELETE FROM sales_plan_details WHERE plan_id = ?', [plan.id]);
      const BATCH = 500;
      for (let i = 0; i < schedItems.length; i += BATCH) {
        const chunk = schedItems.slice(i, i + BATCH);
        const ph = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
        await dbRun(
          `INSERT INTO sales_plan_details
           (plan_id, visit_date, dealer_id, dealer_sap_code, dealer_name, dealer_type,
            purpose_of_visit, sequence, latitude, longitude, distance_from_prev_km,
            route_name, source, visit_status)
           VALUES ${ph}`,
          chunk.flatMap(it => [
            plan.id, it.scheduled_date, it.dealer_id || null,
            it.dealer_sap_code || it.sap_code || it.sfa_code || null,
            it.dealer_name, it.dealer_type || 'DEALER',
            it.purpose_of_visit || 'PJP Scheduled Visit', it.sequence || 1,
            it.latitude || null, it.longitude || null, it.distance_from_prev_km || 0,
            it.route_name || null, it.source || 'AUTO', it.visit_status || 'ACTIVE'
          ])
        );
      }
    }

    const afterVis = schedItems.length;
    const afterDlr = new Set(schedItems.map(x => x.dealer_code)).size;
    report.push({
      plan_id: plan.id, role, emp_code: plan.emp_code, emp_name: plan.emp_name,
      period: `${plan.period_month} ${cycleCode}`, status: plan.status, cap_day: cap,
      before_vis: totalVisits, before_dlr: Number(plan.uniq_dealers || 0), before_maxDay: maxPerDay,
      after_vis: afterVis, after_dlr: afterDlr, mode: 'TRIM_IN_PLACE'
    });
    console.log(`[${idx + 1}/${overPlans.length}] ${apply ? '' : '[dry] '}TRIM_IN_PLACE ${role} ${plan.emp_name} (${plan.period_month} ${cycleCode}): ${totalVisits} -> ${afterVis} (${afterDlr} dealers)`);
  }

  if (apply && affectedPeriods.size > 0) {
    for (const pk of affectedPeriods) {
      const [pm, cyc] = pk.split('|');
      await stampPlanRoutingForPeriod(pm, cyc);
    }
  }

  console.log(`\nSummary -> Scanned: ${plans.length} | Valid: ${skippedOk} | Fixed/Flagged: ${report.length} (regenerate: ${regenCount}, trim: ${trimCount})`);
  if (report.length > 0) console.table(report);
  if (!apply && report.length > 0) {
    console.log('\nDry run only — re-run with `--apply` to persist these changes.');
  }

  await pool.end();
}

run().catch(async (err) => {
  console.error('[fix-existing-plans-capacity] Failed:', err);
  await pool.end().catch(() => {});
  process.exit(1);
});

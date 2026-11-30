// Two-stage attendance finalizer.
//
// Runs public.finalize_attendance() (db/migrations/20261130120000_two_stage_attendance.sql)
// on a timer, so attendance moves on even when no portal is open:
//   * a morning-only day becomes Half Day Present once the afternoon window closes;
//   * at the final cut-off, students with no morning tap are marked Absent.
// The function is idempotent and uses the database clock, so running it often,
// late, or from several server instances at once is safe.
export const FINALIZE_INTERVAL_MS = 60 * 1000;

export function createAttendanceFinalizer({ db, log = console }) {
  let busy = false;
  let missingReported = false;

  async function run(now = null) {
    if (busy) return null;
    busy = true;
    try {
      const { rows } = await db.run(null, query => query(
        'select public.finalize_attendance($1::timestamptz)::text as body', [now]));
      const result = JSON.parse(rows[0].body);
      if (result.half_day || result.absent) {
        log.log?.(`Attendance finalized for ${result.date}: ${result.half_day} half day, ${result.absent} absent.`);
      }
      missingReported = false;
      return result;
    } catch (error) {
      // 42883: the migration has not been applied yet. Say so once, not every minute.
      if (error?.code === '42883') {
        if (!missingReported) log.error('Attendance finalizer: run `npm run db:migrate` (finalize_attendance() is missing).');
        missingReported = true;
      } else {
        log.error('Attendance finalizer failed:', error?.message || error);
      }
      return null;
    } finally {
      busy = false;
    }
  }

  return { run };
}

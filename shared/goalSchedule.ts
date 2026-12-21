export type RepeatRule = 'none' | 'daily' | 'weekdays' | 'weekly' | 'monthly'
export type Schedule = { date: string; repeatRule?: RepeatRule; repeatUntil?: string | null }

// ISO calendar dates use UTC arithmetic so a DST transition never skips a day.
export function occursOn(goal: Schedule, date: string) {
  if (!goal.repeatRule || goal.repeatRule === 'none') return date === goal.date
  if (date < goal.date || (goal.repeatUntil && date > goal.repeatUntil)) return false
  const day = new Date(date + 'T00:00:00Z')
  switch (goal.repeatRule) {
    case 'daily':
      return true
    case 'weekdays':
      return day.getUTCDay() > 0 && day.getUTCDay() < 6
    case 'weekly':
      return day.getUTCDay() === new Date(goal.date + 'T00:00:00Z').getUTCDay()
    case 'monthly':
      return date.slice(8) === goal.date.slice(8)
  }
}

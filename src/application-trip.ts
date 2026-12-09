import type { ApplicationField, ApplicationValues, TripControl, TripSuite } from './application-contract.js';
import { attendanceTime } from './application-time.js';
import { object } from './dws.js';

type Row = Record<string, unknown>;
type Leg = Record<string, string | string[]>;
type WireValue = { id: string; name: string; value: string | number };
const dayMs = 86_400_000;

export function isTripSuite(component: unknown) {
  return object(object(component)?.props)?.bizType === 'alitrip.business';
}

export function tripFields(component: Row, siblings: unknown[]): ApplicationField[] | undefined {
  const props = object(component.props);
  if (props?.unit !== 'halfDay') return;
  const byAlias = (items: unknown, alias: string, type: string) => {
    if (!Array.isArray(items)) return;
    const matches = items.map(object).filter((item) => object(item?.props)?.bizAlias === alias);
    const row = matches[0];
    const p = object(row?.props);
    if (matches.length === 1 && row && (row.componentName ?? row.componentType) === type &&
      typeof p?.id === 'string' && p.id && typeof p.label === 'string' && p.label) {
      return { row, props: p, control: { id: p.id, name: p.label, alias } };
    }
  };
  const children = component.children ?? props.children;
  const visible = object(props.childFieldVisible);
  if (['partner', 'costCenter', 'invoiceTitle'].some((alias) => visible?.[alias] !== false)) return;
  const reason = byAlias(children, 'reason', 'TextField');
  const memo = byAlias(children, 'memo', 'TextareaField');
  const table = byAlias(children, 'itinerary', 'TableField');
  const days = byAlias(children, 'days', 'NumberField');
  const row = table?.row.children ?? table?.props.children;
  const vehicle = byAlias(row, 'vehicle', 'DDSelectField');
  const direction = byAlias(row, 'singleOrReturn', 'DDSelectField');
  const departure = byAlias(row, 'departure', 'TextField');
  const arrival = byAlias(row, 'arrival', 'TextField');
  const from = byAlias(row, 'startTime', 'DDDateField');
  const to = byAlias(row, 'endTime', 'DDDateField');
  const duration = byAlias(row, 'duration', 'NumberField');
  if (!Array.isArray(children) || children.length !== 7 || !Array.isArray(row) || row.length !== 7 ||
    !reason || !memo || !table || !days || !vehicle || !direction || !departure || !arrival || !from || !to || !duration ||
    [from, to].some(({ props: p }) => p.format !== 'yyyy-MM-dd A')) return;

  const options = (raw: unknown) => Array.isArray(raw) ? raw.flatMap((value) => {
    const label = typeof value === 'string' ? value : object(value)?.value;
    return typeof label === 'string' && label ? [label] : [];
  }) : [];
  const transport = siblings.map(object).find((item) => item?.componentName === 'DDSelectField' &&
    object(item.props)?.label === vehicle.control.name);
  const vehicleOptions = options(vehicle.props.options);
  const directionOptions = options(direction.props.options);
  const select = (control: TripControl, values: string[]): ApplicationField => ({
    name: control.name, required: true, input: 'select', options: values, tripControl: control,
  });
  const field = (control: TripControl, input: ApplicationField['input'], required: boolean): ApplicationField => ({
    name: control.name, input, required, tripControl: control,
  });
  const vehicles = vehicleOptions.length ? vehicleOptions : options(object(transport?.props)?.options);
  if (!vehicles.length) return;
  const suite: TripSuite = {
    table: table.control, duration: duration.control, days: days.control, from: from.control, to: to.control,
    action: typeof table.props.actionName === 'string' ? table.props.actionName : '添加行程',
  };
  return [field(reason.control, 'text', true), {
    name: table.control.name, input: 'table', required: true, trip: suite, children: [
      select(vehicle.control, vehicles), select(direction.control, directionOptions.length ? directionOptions : ['单程', '往返']),
      field(departure.control, 'text', true), field(arrival.control, 'text', true),
      field(from.control, 'half-day', true), field(to.control, 'half-day', true),
    ],
  }, field(memo.control, 'textarea', false)];
}

function range(suite: TripSuite, leg: Leg, index: number) {
  const from = attendanceTime(String(leg[suite.from.name] ?? ''));
  const to = attendanceTime(String(leg[suite.to.name] ?? ''));
  if (from?.unit !== 'halfDay' || to?.unit !== 'halfDay' || from.ms > to.ms) {
    throw new Error('第 ' + (index + 1) + ' 段行程的结束时间须在开始时间当天或之后。');
  }
  return { from, to };
}

export async function tripPreview(field: ApplicationField, values: ApplicationValues, calculate: (args: string[]) => Promise<Row>) {
  const suite = field.trip!;
  const legs = values[field.name] as Leg[];
  const ranges = legs.map((leg, index) => range(suite, leg, index));
  const cache = new Map<string, Promise<number>>();
  function days({ from, to }: typeof ranges[number]) {
    const key = from.value + ':' + to.value;
    let quote = cache.get(key);
    if (!quote) {
      const half = (value: string) => value.endsWith('上午') ? 'AM' : 'PM';
      quote = calculate(['--biz-type', '2', '--approve-biz-type', 'alitrip.business', '--duration-mode', '2',
        '--start', from.date, '--end', to.date, '--half-start', half(from.value), '--half-end', half(to.value)])
        .then((payload) => {
          const result = object(object(payload.data ?? payload.result)?.value);
          const amount = Number(result?.durationInDay ?? NaN);
          if (!Number.isFinite(amount) || amount <= 0 || Number(result?.overtimeDurationStatus ?? 0) !== 0) {
            throw new Error('钉钉未返回有效的出差时长，请核对行程日期。');
          }
          return amount;
        });
      cache.set(key, quote);
    }
    return quote;
  }
  const combined: typeof ranges = [];
  for (const item of [...ranges].sort((a, b) => a.from.ms - b.from.ms)) {
    const last = combined.at(-1);
    if (last && item.from.ms <= last.to.ms + dayMs / 2) {
      if (item.to.ms > last.to.ms) last.to = item.to;
    } else combined.push({ ...item });
  }
  const [durations, totals] = await Promise.all([Promise.all(ranges.map(days)), Promise.all(combined.map(days))]);
  const total = totals.reduce((sum, amount) => sum + amount, 0);
  const cell = (control: TripControl, value: string | number) => ({
    bizAlias: control.alias, label: control.name, key: control.id, value,
  });
  const rows = legs.map((leg, index) => ({
    rowNumber: suite.table.id + '_' + (index + 1),
    rowValue: [...field.children!.map(({ name, tripControl }) => cell(tripControl!, String(leg[name]))),
      cell(suite.duration, durations[index]!)],
  }));
  const wire: WireValue[] = [
    { id: suite.table.id, name: suite.table.name, value: JSON.stringify(rows) },
    { id: suite.days.id, name: suite.days.name, value: total },
  ];
  return { wire, review: { field: field.name, days: total, durations } };
}

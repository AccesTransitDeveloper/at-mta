import { useState } from "react";
import { Button } from "@/components/ui/button";

const sourceNames: Record<string, string> = {
  "triplink-tripget": "TripLink · TripGet API",
  "triplink-stream": "TripLink · поток событий",
  "myle-rest": "MyLe · API",
  "myle-socket": "MyLe · поток событий",
  "sentry-webhook": "Sentry · входящая поездка",
  "broker-webhook": "Broker · webhook",
};

function FieldValue({ value }: { value: unknown }) {
  if (value && typeof value === "object") {
    const entries = Array.isArray(value)
      ? value.map((item, index) => [String(index + 1), item] as const)
      : Object.entries(value);
    return <div className="space-y-1 border-l border-border pl-3">
      {entries.map(([key, item]) => (
        <div key={key} className="text-xs">
          <span className="font-medium text-muted-foreground break-all">{key}: </span>
          <FieldValue value={item} />
        </div>
      ))}
      {entries.length === 0 && <span className="text-muted-foreground">Пусто</span>}
    </div>;
  }
  return <span className="whitespace-pre-wrap break-all">{value === null ? "Не передано" : String(value)}</span>;
}

/** Trip detail only. The API omits these data for non-administrators. */
export function BrokerTripData({ tripId, data }: { tripId: number; data?: Record<string, unknown> | null }) {
  const [raw, setRaw] = useState(false);
  if (!data || Object.keys(data).length === 0) {
    return <section className="rounded-lg border border-border p-3 text-xs text-muted-foreground">
      Полный ответ брокера не сохранён для этой поездки или недоступен вашей роли.
      Старые поездки получат данные при повторном ответе брокера.
    </section>;
  }
  const download = () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `broker-trip-${tripId}.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return <section className="rounded-lg border border-border p-3 space-y-3">
    <h4 className="text-sm font-semibold">Все данные брокера</h4>
    <p className="text-xs text-muted-foreground">
      Последний ответ по каждому каналу. Только данные поездки, без служебных ключей.
      Отсутствующие поля не выдумываются. В TripLink неизвестные поля обозначены номерами;
      исходное сообщение сохранено в Base64 для точной расшифровки.
    </p>
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" size="sm" onClick={download}>Скачать JSON</Button>
      <Button variant="ghost" size="sm" onClick={() => setRaw(!raw)}>{raw ? "Показать поля" : "Показать JSON"}</Button>
    </div>
    {raw ? <pre className="max-h-80 overflow-auto rounded bg-muted p-2 text-[11px] whitespace-pre-wrap break-all">{JSON.stringify(data, null, 2)}</pre>
      : Object.entries(data).map(([source, snapshot]) => {
        const entry = snapshot as { receivedAt?: string; payload?: unknown };
        return <details key={source} className="rounded border border-border p-2">
          <summary className="cursor-pointer text-xs font-medium">
            {sourceNames[source] ?? source}
            {entry.receivedAt && <span className="block font-normal text-muted-foreground">{new Date(entry.receivedAt).toLocaleString()}</span>}
          </summary>
          <div className="mt-3 max-h-80 overflow-auto"><FieldValue value={entry.payload} /></div>
        </details>;
      })}
    <p className="text-[11px] text-muted-foreground">Содержит данные пассажира. Не отправляйте файл в публичные чаты.</p>
  </section>;
}
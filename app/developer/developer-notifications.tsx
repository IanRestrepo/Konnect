"use client";

import { useRef, useState } from "react";
import { Bell, Send } from "lucide-react";
import { EVENTO_AVISOS } from "@/components/shell/notifications";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, Input, Select, Textarea } from "@/components/ui/field";
import { Modal } from "@/components/ui/modal";

export function DeveloperNotifications({ pushEnabled }: { pushEnabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [later, setLater] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [zone, setZone] = useState("");
  const requestId = useRef("");
  const submitting = useRef(false);

  function compose() {
    requestId.current = crypto.randomUUID();
    setZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
    setError("");
    setLater(false);
    setOpen(true);
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const form = new FormData(event.currentTarget);
    const date = later ? new Date(String(form.get("date"))) : null;
    if (date && !(date.getTime() > Date.now())) {
      setError("Elige una fecha y hora futuras.");
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/developer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accion: "notificacion", requestId: requestId.current, title: form.get("title"),
          body: form.get("body"), scheduledAt: date?.toISOString(), push: form.has("push"),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "No se pudo guardar la notificación.");
      const audience = data.destinatarios === 1 ? "1 cuenta" : `${data.destinatarios} cuentas`;
      setConfirmation(date
        ? `Programada para el ${date.toLocaleString("es-CO")} (${zone}) · ${audience}.`
        : `Notificación enviada a la campana de ${audience}.`);
      window.dispatchEvent(new Event(EVENTO_AVISOS));
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo guardar la notificación.");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <section aria-label="Notificaciones del equipo">
      <Card className="flex flex-wrap items-center justify-between gap-4 px-4 py-4">
        <div>
          <h2 className="flex items-center gap-2 text-[15px] font-semibold">
            <Bell size={16} /> Notificaciones del equipo
          </h2>
          <p className="mt-1 text-[12.5px] text-[var(--text-muted)]">
            Envía un mensaje a la campana de todas las cuentas activas.
          </p>
          <p role="status" className="text-[12.5px] text-[var(--ok)]">{confirmation}</p>
        </div>
        <Button variant="accent" onClick={compose}><Send size={15} /> Nueva notificación</Button>
      </Card>
      <Modal open={open} onClose={() => { if (!busy) setOpen(false); }} icon={Bell}
        title="Nueva notificación" description="Destinatarios · Todo el equipo activo"
        footer={<>
          <Button variant="ghost" disabled={busy} onClick={() => setOpen(false)}>Cancelar</Button>
          <Button variant="primary" form="team-notice-form" type="submit" disabled={busy}>
            {busy ? "Guardando…" : later ? "Programar notificación" : "Enviar ahora"}
          </Button>
        </>}
      >
        <form id="team-notice-form" onSubmit={submit} className="space-y-4">
          <Field htmlFor="notice-title" label="Título">
            <Input id="notice-title" name="title" required maxLength={90} autoFocus />
          </Field>
          <Field htmlFor="notice-body" label="Mensaje">
            <Textarea id="notice-body" name="body" required maxLength={500} rows={3} />
          </Field>
          <Field htmlFor="notice-mode" label="Cuándo enviarla">
            <Select id="notice-mode" value={later ? "later" : "now"} onChange={e => setLater(e.target.value === "later")}>
              <option value="now">Ahora</option>
              <option value="later">Programar para más tarde</option>
            </Select>
          </Field>
          {later && <Field htmlFor="notice-date" label="Fecha y hora" hint={`Zona horaria de tu dispositivo · ${zone}`}>
            <Input id="notice-date" name="date" type="datetime-local" required />
          </Field>}
          <label className="flex items-start gap-2 text-[13px]">
            <input className="mt-1" type="checkbox" name="push" disabled={!pushEnabled} />
            <span>Enviar también por push
              <small className="block text-[12px] text-[var(--text-muted)]">
                {pushEnabled ? "Llega a los dispositivos que activaron los avisos, incluso con Konnect cerrado." : "Faltan las claves VAPID en este entorno."}
                {pushEnabled && later && " Los envíos programados se revisan cada 10 minutos."}
              </small>
            </span>
          </label>
          {error && <p role="alert" className="text-[13px] text-[var(--danger)]">{error}</p>}
        </form>
      </Modal>
    </section>
  );
}

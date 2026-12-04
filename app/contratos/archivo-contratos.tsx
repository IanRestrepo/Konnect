"use client";

import { useState } from "react";
import { ArrowLeft, Building2, ChevronRight, ExternalLink, FileText, Plus, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { ListBox, ListRow, RowIcon } from "@/components/ui/list";
import { PageTitle } from "@/components/ui/section";
import { Segmented } from "@/components/shell/toolbar";
import type { ContratoArchivado } from "@/lib/contratos";
import { formatDate } from "@/lib/utils";
import { ContractForm, type Catalogos, type Tipo } from "./contract-form";

export function ArchivoContratos({ contratos, ...catalogos }: Catalogos & { contratos: ContratoArchivado[] }) {
  const [tipo, setTipo] = useState<Tipo>("empresa");
  const [parte, setParte] = useState("");
  const [nuevo, setNuevo] = useState(false);
  const esEmpresa = tipo === "empresa";
  const Icono = esEmpresa ? Building2 : Users;
  const partes = esEmpresa ? catalogos.empresas : catalogos.influencers;
  const seleccion = partes.find(p => p.id === parte);
  const carpetas = new Map<string, ContratoArchivado[]>();
  for (const contrato of contratos) {
    const id = esEmpresa ? contrato.company?.id ?? contrato.campaign?.companyId : contrato.creator?.id;
    if (!id) continue;
    const grupo = carpetas.get(id);
    if (grupo) grupo.push(contrato);
    else carpetas.set(id, [contrato]);
  }
  const documentos = carpetas.get(parte) ?? [];
  return <div className="space-y-6">
    <PageTitle title="Contratos" description="Consulta los acuerdos y sus anexos por empresa o influencer."
      actions={<Button variant="primary" onClick={() => setNuevo(true)}><Plus size={16} />Nuevo contrato</Button>} />
    <div className="flex">
      <Segmented<Tipo> value={tipo} onChange={t => { setTipo(t); setParte(""); }}
        options={[{ id: "empresa", label: "Empresas" }, { id: "influencer", label: "Influencers" }]} />
    </div>
    {seleccion ? <div className="space-y-3">
      <Button size="sm" variant="ghost" onClick={() => setParte("")}><ArrowLeft size={14} />{esEmpresa ? "Empresas" : "Influencers"}</Button>
      <h2 className="text-[16px] font-semibold">{seleccion.name}</h2>
      {documentos.length ? <ListBox>{documentos.map(doc => (
        <a key={doc.id} href={`/api/contratos/${doc.id}`} target="_blank" rel="noreferrer"
          className="flex items-center gap-3 px-4 py-3 hover:bg-[var(--surface-2)]">
          <RowIcon><FileText size={16} /></RowIcon>
          <span className="min-w-0 flex-1"><span className="block break-all font-medium">{doc.fileName}</span>
            <span className="block text-xs text-[var(--text-muted)]">
              {doc.campaign?.name ?? "Contrato general"} · {doc.creator?.name ?? doc.company?.name} · {formatDate(doc.createdAt)}
            </span></span>
          <ExternalLink size={15} aria-label="Abrir PDF" />
        </a>
      ))}</ListBox> : <EmptyState icon={FileText} title="Sin contratos archivados" />}
    </div> : partes.length ? <ListBox>{partes.map(p => {
      const cantidad = carpetas.get(p.id)?.length ?? 0;
      return <ListRow key={p.id} leading={<RowIcon><Icono size={16} /></RowIcon>} title={p.name}
        subtitle={cantidad === 1 ? "1 contrato" : `${cantidad} contratos`}
        trailing={<ChevronRight size={15} />} onClick={() => setParte(p.id)} />;
    })}</ListBox> : <EmptyState icon={Icono} title={esEmpresa ? "Sin empresas registradas" : "Sin influencers registrados"} />}
    {nuevo && <ContractForm {...catalogos} inicial={tipo} parteInicial={parte} onClose={() => setNuevo(false)}
      onSaved={(t, id) => { setTipo(t); setParte(id); setNuevo(false); }} />}
  </div>;
}

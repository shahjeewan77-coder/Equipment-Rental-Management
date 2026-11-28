import { useRef, useState } from "react";
import { Download, History, Upload } from "lucide-react";
import { trpc } from "@/_core/trpc";
import { AppLayout } from "@/components/AppLayout";
import { Button } from "@/components/ui/button";
import { PageHeader, Select } from "@/components/ui/primitives";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { AuditTrail } from "@/components/OwnerRecordActions";

/**
 * The audit trail. The owner can edit and delete ANY record — including orders
 * that are already dispatched or on rent — so this is where that power is
 * reviewable: who changed what, when, and what the delete took with it.
 *
 * Owner-only. A driver has no route here (the guard redirects), and the server
 * refuses `admin.auditLog` regardless.
 */
const ENTITIES = [
  { value: "", label: "Everything" },
  { value: "order", label: "Orders" },
  { value: "customer", label: "Customers" },
  { value: "equipment", label: "Equipment" },
  { value: "vehicle", label: "Vehicles" },
  { value: "invoice", label: "Invoices" },
  { value: "receipt", label: "Receipts" },
  { value: "user", label: "Users" },
];

export default function AuditLog() {
  const [entity, setEntity] = useState("");
  const [statusMessage, setStatusMessage] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const utils = trpc.useUtils();

  const exportQuery = trpc.admin.exportBackup.useQuery(undefined, { enabled: false });
  const restoreMutation = trpc.admin.restoreBackup.useMutation({
    onSuccess: async (counts) => {
      await utils.invalidate();
      setStatusMessage({
        type: "ok",
        text: `Backup restored: ${counts.customers} customers, ${counts.equipment} equipment items, ${counts.orders} orders, ${counts.invoices} invoices, and ${counts.receipts} receipts.`,
      });
    },
    onError: (err) => {
      setStatusMessage({
        type: "err",
        text: err.message || "Failed to restore backup file.",
      });
    },
  });

  async function handleDownloadBackup() {
    setStatusMessage(null);
    const res = await exportQuery.refetch();
    if (res.error || !res.data) {
      setStatusMessage({
        type: "err",
        text: res.error?.message || "Could not export backup.",
      });
      return;
    }
    const json = JSON.stringify(res.data, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const dateStamp = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `badimalika-backup-${dateStamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    const customerCount = res.data.tables?.customers?.length ?? 0;
    const orderCount = res.data.tables?.orders?.length ?? 0;
    setStatusMessage({
      type: "ok",
      text: `Downloaded backup (${customerCount} customers, ${orderCount} orders).`,
    });
  }

  async function handleFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    setStatusMessage(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (parsed?.format !== 1 || !parsed?.tables || !Array.isArray(parsed.tables.customers)) {
        setStatusMessage({
          type: "err",
          text: "Invalid backup file format. Please select a valid format 1 JSON backup exported from this app.",
        });
        return;
      }

      const t = parsed.tables;
      const confirmed = window.confirm(
        `Restore backup (${parsed.accountName ?? file.name}) from ${parsed.createdAt ?? file.name}?\n\n` +
          `This will replace your current local data with:\n` +
          `• ${t.customers?.length ?? 0} customers\n` +
          `• ${t.equipment?.length ?? 0} equipment items\n` +
          `• ${t.orders?.length ?? 0} orders\n` +
          `• ${t.invoices?.length ?? 0} invoices\n` +
          `• ${t.receipts?.length ?? 0} receipts\n\n` +
          `Continue?`,
      );
      if (!confirmed) return;

      await restoreMutation.mutateAsync(parsed);
    } catch (err) {
      setStatusMessage({
        type: "err",
        text: err instanceof Error ? err.message : "Could not read JSON backup file.",
      });
    }
  }

  return (
    <AppLayout>
      <PageHeader
        title="Audit trail"
        subtitle={
          <>
            Every owner edit and delete, with who did it and when. This is the record behind the ability to change
            anything at any stage. <History className="inline h-3.5 w-3.5" />
          </>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={handleFileSelected}
            />
            <Button
              type="button"
              variant="outline"
              onClick={handleDownloadBackup}
              disabled={exportQuery.isFetching || restoreMutation.isPending}
            >
              <Download className="h-4 w-4" />
              {exportQuery.isFetching ? "Exporting..." : "Download backup"}
            </Button>
            <Button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={restoreMutation.isPending || exportQuery.isFetching}
            >
              <Upload className="h-4 w-4" />
              {restoreMutation.isPending ? "Restoring..." : "Restore backup"}
            </Button>
          </div>
        }
      />

      {statusMessage && (
        <div
          className={`mb-4 rounded-lg border px-4 py-3 text-sm ${
            statusMessage.type === "ok"
              ? "border-emerald-200 bg-emerald-50 text-emerald-900"
              : "border-red-200 bg-red-50 text-red-900"
          }`}
        >
          {statusMessage.text}
        </div>
      )}

      <Card>
        <CardHeader className="flex-row items-center justify-between space-y-0">
          <CardTitle className="text-base">Recent activity</CardTitle>
          <Select value={entity} onChange={(e) => setEntity(e.target.value)} className="w-44">
            {ENTITIES.map((e) => (
              <option key={e.value} value={e.value}>
                {e.label}
              </option>
            ))}
          </Select>
        </CardHeader>
        <CardContent>
          <AuditTrail entity={entity || undefined} limit={100} />
        </CardContent>
      </Card>
    </AppLayout>
  );
}
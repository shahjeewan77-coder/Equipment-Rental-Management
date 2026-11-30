// ── AGENT-OWNED: tRPC API surface ─────────────────────────────────────────────
// Thin procedures: validate with zod, call server/db.ts, map expected failures to
// TRPCErrors. Auth is provided by _core — never reimplemented here.
import { createHash, randomBytes, randomInt } from "node:crypto";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import type { Context as HonoContext } from "hono";
import { hash as bcryptHash, compare as bcryptCompare } from "bcryptjs";
import { router, publicProcedure, protectedProcedure } from "./_core/trpc";
import { authProvider, registerLocalUser, AuthError, EmailTakenError } from "./_core/auth";
import { storageCommit, storageDeleteOwned, storageListByOwner, storagePutUrl, StorageError } from "./_core/storage";
import * as q from "./db";
import { kathmanduToday } from "../shared/bs-calendar";
import { resolveBsRange } from "../shared/bs-range";
import { sendMail, otpEmail } from "./services/smtp-mail";
import { notifyOrderStatus, sendTestSms } from "./services/order-sms";
import { sendCustomMessageToCustomers, sendDeliveryMessageForOrder } from "./services/bulk-sms";
import { missingSmsPasalVars, smsPasalConfigured } from "./services/sms-pasal";
import { dispatchWebhookEvent, WEBHOOK_EVENTS } from "./services/webhooks";
import { MESSAGE_MODES, MAX_CUSTOM_MESSAGE_LENGTH, SMS_EVENTS } from "../shared/sms";
import { adminRouter } from "./admin-router";

const IS_PROD = process.env.NODE_ENV === "production";

export function sanitizeBasename(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? "";
  const dotAt = base.lastIndexOf(".");
  const hasExtension = dotAt > 0;

  const rawStem = hasExtension ? base.slice(0, dotAt) : base;
  const rawExt = hasExtension ? base.slice(dotAt + 1) : "";

  const clean = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "");
  const stem = clean(rawStem).replace(/^\.+/, "");
  const ext = clean(rawExt).replace(/^\.+/, "").slice(0, 10);

  const safeStem = stem || "upload";
  return ext ? `${safeStem}.${ext}` : safeStem;
}

const RESET_TTL_MS = 10 * 60_000;
const RESET_MAX_ATTEMPTS = 5;
const RESET_COOLDOWN_MS = 60_000;
const RESET_MAX_PER_WINDOW = 5;
const RESET_WINDOW_MS = 60 * 60_000;

function clientIp(c: HonoContext): string {
  const fwd = c.req.header("x-forwarded-for");
  if (fwd) return fwd.split(",")[0]!.trim();
  return c.req.header("x-real-ip") ?? "unknown";
}

function generateOtp(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

const IP_SALT = randomInt(0, 2 ** 31).toString(36) + Date.now().toString(36);

function hashIp(ip: string): string {
  return createHash("sha256").update(`${IP_SALT}:${ip}`).digest("hex").slice(0, 32);
}

async function requireOwner(userId: string) {
  const profile = await q.getProfile(userId);
  if (!profile || profile.role !== "owner") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Only the owner can do this." });
  }
  return profile;
}

async function resolveDriver(accountId: string, userId: string) {
  return q.getDriverByUserId(accountId, userId);
}

async function actorNameFor(userId: string, accountId: string): Promise<string | null> {
  const d = await q.getDriverByUserId(accountId, userId);
  if (d?.name) return d.name;
  const p = await q.getProfile(userId);
  return p?.displayName ?? null;
}

async function notifyModeAware(
  accountId: string,
  orderId: string,
  event: "approved" | "on_transit" | "delivered" | "returned",
) {
  try {
    if (event === "delivered") {
      const mode = await q.getMessageMode(accountId);
      if (mode === "delivery") {
        await sendDeliveryMessageForOrder(accountId, orderId);
        return;
      }
    }
    await notifyOrderStatus(accountId, orderId, event);
  } catch (e) {
    console.error(`[sms] notification for ${event} on order ${orderId} threw`, e instanceof Error ? e.message : e);
  }
}

const basisEnum = z.enum(["day", "hour", "pillar"]);

const orderItemSchema = z.object({
  equipmentId: z.uuid(),
  basis: basisEnum,
  rate: z.number().min(0),
  actualQty: z.number().min(0),
  billedQty: z.number().min(0),
  units: z.number().min(0),
});

const authRouter = router({
  me: publicProcedure.query(({ ctx }) => ctx.user),

  signup: publicProcedure
    .input(z.object({ email: z.email(), password: z.string().min(8), name: z.string().optional() }))
    .mutation(async ({ ctx, input }) => {
      const owners = await q.countOwners();
      if (owners > 0) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "An owner account already exists. Ask your owner to create your login.",
        });
      }
      try {
        const user = await registerLocalUser(input.email, input.password, input.name);
        await q.ensureOwnerProfile(user.id, input.name ?? null);
        await q.seedDemoData(user.id);
        await authProvider().login(ctx.c, input.email, input.password);
        return user;
      } catch (e: unknown) {
        if (e instanceof EmailTakenError) throw new TRPCError({ code: "CONFLICT", message: e.message });
        throw e;
      }
    }),

  login: publicProcedure
    .input(z.object({ email: z.string().min(1), password: z.string() }))
    .mutation(async ({ ctx, input }) => {
      try {
        const email = await q.resolveLoginEmail(input.email);
        if (!email) throw new AuthError("Invalid username or password");
        return await authProvider().login(ctx.c, email, input.password);
      } catch (e) {
        if (e instanceof AuthError) throw new TRPCError({ code: "UNAUTHORIZED", message: e.message });
        throw e;
      }
    }),

  logout: publicProcedure.mutation(async ({ ctx }) => {
    await authProvider().logout(ctx.c);
    return { ok: true };
  }),

  requestPasswordReset: publicProcedure
    .input(z.object({ email: z.string().min(3) }))
    .mutation(async ({ ctx, input }) => {
      const ip = hashIp(clientIp(ctx.c));
      const windowStart = new Date(Date.now() - RESET_WINDOW_MS);

      if ((await q.countResetRequestsForIp(ip, windowStart)) >= RESET_MAX_PER_WINDOW) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many reset requests from this device. Please try again in an hour.",
        });
      }
      const last = await q.latestResetRequestForIp(ip);
      if (last) {
        const elapsed = Date.now() - new Date(last.createdAt).getTime();
        if (elapsed < RESET_COOLDOWN_MS) {
          const wait = Math.ceil((RESET_COOLDOWN_MS - elapsed) / 1000);
          throw new TRPCError({
            code: "TOO_MANY_REQUESTS",
            message: `Please wait ${wait}s before requesting another code.`,
          });
        }
      }

      const user = await q.findUserByEmail(input.email);
      if (!user) return { ok: true, sent: false, status: "unknown" as const };

      if ((await q.countResetRequestsForUser(user.id, windowStart)) >= RESET_MAX_PER_WINDOW) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many reset requests for this account. Please try again in an hour.",
        });
      }

      const otp = generateOtp();
      await q.createResetCode({
        userId: user.id,
        codeHash: await bcryptHash(otp, 10),
        expiresAt: new Date(Date.now() + RESET_TTL_MS),
        requestIp: ip,
      });

      const { text, html } = otpEmail(otp, Math.round(RESET_TTL_MS / 60_000));
      const mail = await sendMail({
        to: user.email,
        subject: "Your password reset code",
        text,
        html,
      });

      const unwired = !mail.sent;
      if (unwired) console.warn(`[otp] ${user.email} code=${otp} (SMTP ${mail.status})`);

      return {
        ok: true,
        sent: mail.sent,
        status: mail.status,
        devCode: unwired && !IS_PROD ? otp : null,
        expiresInMinutes: Math.round(RESET_TTL_MS / 60_000),
      };
    }),

  verifyResetCode: publicProcedure
    .input(z.object({ email: z.string().min(3), code: z.string().min(4) }))
    .mutation(async ({ input }) => {
      await assertResetCode(input.email, input.code);
      return { ok: true };
    }),

  resetPassword: publicProcedure
    .input(z.object({ email: z.string().min(3), code: z.string().min(4), password: z.string().min(8) }))
    .mutation(async ({ input }) => {
      const row = await assertResetCode(input.email, input.code);
      if (!(await q.consumeResetCode(row.id))) {
        throw new TRPCError({ code: "CONFLICT", message: "That code has already been used." });
      }
      await q.setUserPassword(row.userId, await bcryptHash(input.password, 10));
      return { ok: true };
    }),
});

async function assertResetCode(email: string, code: string) {
  const invalid = new TRPCError({ code: "UNAUTHORIZED", message: "That code is not valid or has expired." });

  const user = await q.findUserByEmail(email);
  if (!user) throw invalid;

  const row = await q.activeResetCode(user.id);
  if (!row) throw invalid;
  if (new Date(row.expiresAt).getTime() < Date.now()) throw invalid;
  if (row.attempts >= RESET_MAX_ATTEMPTS) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Too many wrong attempts. Please request a new code.",
    });
  }
  if (!(await bcryptCompare(code.trim(), row.codeHash))) {
    await q.bumpResetAttempts(row.id);
    throw invalid;
  }
  return row;
}

const accountRouter = router({
  me: protectedProcedure.query(async ({ ctx }) => {
    const profile = await q.getProfile(ctx.user.id);
    const accountId = profile?.ownerId ?? ctx.user.id;
    const driver = profile?.role === "driver" ? await resolveDriver(accountId, ctx.user.id) : null;
    return {
      userId: ctx.user.id,
      email: ctx.user.email,
      name: ctx.user.name,
      role: profile?.role ?? "owner",
      displayName: profile?.displayName ?? ctx.user.name,
      phone: profile?.phone ?? null,
      accountId,
      driverId: driver?.id ?? null,
      driverName: driver?.name ?? null,
    };
  }),

  seed: protectedProcedure.mutation(async ({ ctx }) => {
    const accountId = await q.accountIdFor(ctx.user.id);
    return q.seedDemoData(accountId);
  }),
});

const customersRouter = router({
  list: protectedProcedure.query(async ({ ctx }) => {
    const accountId = await q.accountIdFor(ctx.user.id);
    const rows = await q.listCustomers(accountId);
    const profile = await q.getProfile(ctx.user.id);
    if (profile?.role !== "owner") return rows.map((c) => ({ ...c, openingBalance: 0, due: 0, moneyHidden: true }));
    const dues = await q.customerDueMap(accountId);
    return rows.map((c) => ({ ...c, due: dues.get(c.id) ?? 0, moneyHidden: false }));
  }),

  create: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1),
        phone: z.string().optional(),
        address: z.string().optional(),
        openingBalance: z.number().min(0).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const accountId = await q.accountIdFor(ctx.user.id);
      const profile = await q.getProfile(ctx.user.id);
      let created;
      try {
        created = await q.createCustomer({ ownerId: accountId, ...input });
      } catch (e) {
        if (e instanceof q.DuplicateCustomerError) {
          throw new TRPCError({ code: "CONFLICT", message: e.message });
        }
        throw e;
      }
      const opening = profile?.role === "owner" ? (input.openingBalance ?? 0) : 0;
      if (opening > 0) await q.setCustomerOpeningBalance(accountId, created.id, opening);
      return created;
    }),

  ledger: protectedProcedure
    .input(
      z.object({
        customerId: z.uuid(),
        startDateBS: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
        endDateBS: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
      }),
    )
    .query(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const range = resolveBsRange({
        startDateBS: input.startDateBS ?? null,
        endDateBS: input.endDateBS ?? null,
      });
      const ledger = await q.getCustomerLedger(accountId, input.customerId, {
        fromAd: range.fromAd,
        toAd: range.toAd,
      });
      if (!ledger) throw new TRPCError({ code: "NOT_FOUND", message: "Customer not found." });
      return { ...ledger, range };
    }),

  setOpeningBalance: protectedProcedure
    .input(z.object({ customerId: z.uuid(), openingBalance: z.number() }))
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const row = await q.setCustomerOpeningBalance(accountId, input.customerId, input.openingBalance);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Customer not found." });
      return row;
    }),
});

const RECEIPT_MODES = ["cash", "bank", "cheque", "mobile"] as const;

const receiptsRouter = router({
  list: protectedProcedure.query(async ({ ctx }) => {
    await requireOwner(ctx.user.id);
    return q.listReceipts(await q.accountIdFor(ctx.user.id));
  }),

  create: protectedProcedure
    .input(
      z.object({
        customerId: z.uuid(),
        amount: z.number().positive("Enter the amount received."),
        mode: z.enum(RECEIPT_MODES),
        referenceNo: z.string().max(120).optional(),
        notes: z.string().max(2000).optional(),
        dateAd: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a YYYY-MM-DD date")
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const customers = await q.listCustomers(accountId);
      if (!customers.some((c) => c.id === input.customerId)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Pick a customer from this business." });
      }
      const receipt = await q.createReceipt({ ownerId: accountId, ...input });
      void dispatchWebhookEvent(accountId, "receipt.created", { receipt });
      return receipt;
    }),

  remove: protectedProcedure.input(z.object({ id: z.uuid() })).mutation(async ({ ctx, input }) => {
    await requireOwner(ctx.user.id);
    const accountId = await q.accountIdFor(ctx.user.id);
    if (!(await q.deleteReceipt(accountId, input.id))) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Receipt not found." });
    }
    return { ok: true };
  }),
});

const vehiclesRouter = router({
  list: protectedProcedure.query(async ({ ctx }) => q.listVehicles(await q.accountIdFor(ctx.user.id))),
  active: protectedProcedure.query(async ({ ctx }) => q.listActiveVehicles(await q.accountIdFor(ctx.user.id))),

  create: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1, "Give the vehicle a name."),
        number: z.string().min(1, "Give the vehicle a number plate."),
        type: z.string().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const clash = await q.findVehicleByNumber(accountId, input.number);
      if (clash) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `That number plate is already used by ${clash.name}.`,
        });
      }
      const row = await q.createVehicle({ ownerId: accountId, ...input });
      await q.writeAuditLog({
        ownerId: accountId,
        actorUserId: ctx.user.id,
        actorName: await actorNameFor(ctx.user.id, accountId),
        action: "create",
        entity: "vehicle",
        targetId: row.id,
        targetLabel: `${row.name} (${row.number})`,
        summary: `Added vehicle ${row.name} (${row.number}).`,
        detail: { name: row.name, number: row.number, type: row.type },
      });
      return row;
    }),

  deletePreview: protectedProcedure.input(z.object({ id: z.uuid() })).query(async ({ ctx, input }) => {
    await requireOwner(ctx.user.id);
    const accountId = await q.accountIdFor(ctx.user.id);
    const summary = await q.vehicleCascadeSummary(accountId, input.id);
    if (!summary) throw new TRPCError({ code: "NOT_FOUND", message: "Vehicle not found." });
    return summary;
  }),

  update: protectedProcedure
    .input(
      z.object({
        id: z.uuid(),
        name: z.string().min(1, "Give the vehicle a name.").max(200).optional(),
        number: z.string().min(1, "Give the vehicle a number plate.").max(50).optional(),
        type: z.string().max(100).nullish(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const { id, ...patch } = input;
      const res = await q.editVehicleRow(accountId, id, patch);
      if (!res.ok) {
        if (res.reason === "not_found") throw new TRPCError({ code: "NOT_FOUND", message: "Vehicle not found." });
        throw new TRPCError({
          code: "CONFLICT",
          message: `That number plate is already used by ${res.clash.name}.`,
        });
      }
      const changed = Object.keys(patch).filter((k) => k in (res.after as Record<string, unknown>));
      await q.writeAuditLog({
        ownerId: accountId,
        actorUserId: ctx.user.id,
        actorName: await actorNameFor(ctx.user.id, accountId),
        action: "update",
        entity: "vehicle",
        targetId: id,
        targetLabel: `${res.after.name} (${res.after.number})`,
        summary: `Edited vehicle ${res.before.name} (${res.before.number}).`,
        detail: {
          changed,
          before: { name: res.before.name, number: res.before.number, type: res.before.type },
          after: { name: res.after.name, number: res.after.number, type: res.after.type },
        },
      });
      return res.after;
    }),

  remove: protectedProcedure.input(z.object({ id: z.uuid() })).mutation(async ({ ctx, input }) => {
    await requireOwner(ctx.user.id);
    const accountId = await q.accountIdFor(ctx.user.id);
    const res = await q.deleteVehicle(accountId, input.id);
    if (!res.ok) {
      if (res.reason === "not_found") throw new TRPCError({ code: "NOT_FOUND", message: "Vehicle not found." });
      if (res.reason === "already_retired") {
        throw new TRPCError({ code: "CONFLICT", message: "That vehicle has already been retired." });
      }
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "That vehicle is on an active trip. Mark the trip returned (or undo the lock) before removing it.",
      });
    }
    await q.writeAuditLog({
      ownerId: accountId,
      actorUserId: ctx.user.id,
      actorName: await actorNameFor(ctx.user.id, accountId),
      action: "delete",
      entity: "vehicle",
      targetId: input.id,
      targetLabel: `${res.summary.vehicleName} (${res.summary.number})`,
      summary:
        res.mode === "retired"
          ? `Retired vehicle ${res.summary.vehicleName} (${res.summary.number})`
          : `Deleted vehicle ${res.summary.vehicleName} (${res.summary.number})`,
      detail: { mode: res.mode, ...res.summary, orderIds: undefined },
    });
    return { ok: true, mode: res.mode, summary: res.summary };
  }),

  restore: protectedProcedure.input(z.object({ id: z.uuid() })).mutation(async ({ ctx, input }) => {
    await requireOwner(ctx.user.id);
    const accountId = await q.accountIdFor(ctx.user.id);
    const row = await q.reactivateVehicle(accountId, input.id);
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Vehicle not found." });
    return row;
  }),
});

const driversRouter = router({
  list: protectedProcedure.query(async ({ ctx }) => q.listDrivers(await q.accountIdFor(ctx.user.id))),
  active: protectedProcedure.query(async ({ ctx }) => q.listActiveDrivers(await q.accountIdFor(ctx.user.id))),

  create: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1),
        phone: z.string().optional(),
        licenseNo: z.string().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      return q.createDriverRow({ ownerId: accountId, ...input });
    }),

  deletePreview: protectedProcedure.input(z.object({ id: z.uuid() })).query(async ({ ctx, input }) => {
    await requireOwner(ctx.user.id);
    const accountId = await q.accountIdFor(ctx.user.id);
    const summary = await q.driverDeleteSummary(accountId, input.id);
    if (!summary) throw new TRPCError({ code: "NOT_FOUND", message: "Driver not found." });
    return summary;
  }),

  remove: protectedProcedure.input(z.object({ id: z.uuid() })).mutation(async ({ ctx, input }) => {
    await requireOwner(ctx.user.id);
    const accountId = await q.accountIdFor(ctx.user.id);
    const res = await q.deactivateDriver(accountId, input.id);
    if (!res.ok) {
      if (res.reason === "not_found") throw new TRPCError({ code: "NOT_FOUND", message: "Driver not found." });
      if (res.reason === "already_inactive") {
        throw new TRPCError({ code: "CONFLICT", message: "That driver has already been removed." });
      }
      if (res.summary?.activeTripStatus === "on_transit") {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "That driver has locked an order for dispatch. Only the driver who locked it can dispatch it, so undo the lock (or let them dispatch) before removing them.",
        });
      }
      throw new TRPCError({
        code: "CONFLICT",
        message: "That driver is on an active trip. Mark the trip returned before removing them.",
      });
    }
    await q.writeAuditLog({
      ownerId: accountId,
      actorUserId: ctx.user.id,
      actorName: await actorNameFor(ctx.user.id, accountId),
      action: "delete",
      entity: "driver",
      targetId: input.id,
      targetLabel: res.summary?.driverName ?? "driver",
      summary: `Removed driver ${res.summary?.driverName ?? ""} (deactivated, history kept).`,
      detail: { mode: res.mode, summary: res.summary },
    });
    return { ok: true, mode: res.mode, summary: res.summary };
  }),

  restore: protectedProcedure.input(z.object({ id: z.uuid() })).mutation(async ({ ctx, input }) => {
    await requireOwner(ctx.user.id);
    const accountId = await q.accountIdFor(ctx.user.id);
    const row = await q.reactivateDriver(accountId, input.id);
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Driver not found." });
    return row;
  }),

  update: protectedProcedure
    .input(
      z.object({
        id: z.uuid(),
        name: z.string().min(1, "Give the driver a name.").max(200).optional(),
        phone: z.string().max(50).nullish(),
        licenseNo: z.string().max(50).nullish(),
        vehicleId: z.uuid().nullish(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const { id, ...patch } = input;
      const res = await q.editDriverRow(accountId, id, patch);
      if (!res.ok) {
        if (res.reason === "not_found") throw new TRPCError({ code: "NOT_FOUND", message: "Driver not found." });
        if (res.reason === "duplicate_phone") {
          throw new TRPCError({ code: "CONFLICT", message: `That phone number is already used by ${res.clash.name}.` });
        }
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid vehicle selection." });
      }
      await q.writeAuditLog({
        ownerId: accountId,
        actorUserId: ctx.user.id,
        actorName: await actorNameFor(ctx.user.id, accountId),
        action: "update",
        entity: "driver",
        targetId: id,
        targetLabel: res.after.name,
        summary: `Edited driver ${res.before.name}${res.before.name !== res.after.name ? ` → ${res.after.name}` : ""}.`,
        detail: { before: res.before, after: res.after },
      });
      return res.after;
    }),
});

const assignmentsRouter = router({
  mine: protectedProcedure
    .input(z.object({ dateAd: z.string().optional() }).optional())
    .query(async ({ ctx, input }) => {
      const accountId = await q.accountIdFor(ctx.user.id);
      const driver = await resolveDriver(accountId, ctx.user.id);
      if (!driver) return null;
      const dateAd = input?.dateAd ?? kathmanduToday().ad;
      const a = await q.getAssignment(accountId, driver.id, dateAd);
      if (!a) return null;
      const vehicles = await q.listVehicles(accountId);
      const v = vehicles.find((x) => x.id === a.vehicleId) ?? null;
      return { ...a, vehicleName: v?.name ?? null, vehicleNumber: v?.number ?? null };
    }),

  setMine: protectedProcedure
    .input(z.object({ vehicleId: z.uuid(), dateAd: z.string().optional() }))
    .mutation(async ({ ctx, input }) => {
      const accountId = await q.accountIdFor(ctx.user.id);
      const driver = await resolveDriver(accountId, ctx.user.id);
      if (!driver) throw new TRPCError({ code: "FORBIDDEN", message: "No driver profile linked." });
      const vehicles = await q.listActiveVehicles(accountId);
      if (!vehicles.some((v) => v.id === input.vehicleId)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Pick an active vehicle." });
      }
      const today = kathmanduToday();
      const dateAd = input.dateAd ?? today.ad;
      const dateBs = dateAd === today.ad ? today.bsIso : q.bsIso(q.adIsoToBs(dateAd));
      return q.upsertAssignment({ ownerId: accountId, driverId: driver.id, vehicleId: input.vehicleId, dateAd, dateBs });
    }),

  forDate: protectedProcedure
    .input(z.object({ dateAd: z.string().optional() }).optional())
    .query(async ({ ctx, input }) => {
      const accountId = await q.accountIdFor(ctx.user.id);
      return q.listAssignmentsForDate(accountId, input?.dateAd ?? kathmanduToday().ad);
    }),

  recent: protectedProcedure.query(async ({ ctx }) => q.listRecentAssignments(await q.accountIdFor(ctx.user.id))),
});

const equipmentRouter = router({
  list: protectedProcedure.query(async ({ ctx }) => q.listEquipment(await q.accountIdFor(ctx.user.id))),

  create: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1),
        code: z.string().optional(),
        unit: z.string().optional(),
        totalQty: z.number().min(0).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      return q.createEquipment({ ownerId: accountId, ...input });
    }),

  update: protectedProcedure
    .input(
      z.object({
        id: z.uuid(),
        name: z.string().min(1).optional(),
        code: z.string().optional(),
        unit: z.string().optional(),
        totalQty: z.number().min(0).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const { id, ...patch } = input;
      const row = await q.updateEquipment(accountId, id, patch);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Equipment not found." });
      return row;
    }),

  movements: protectedProcedure
    .input(z.object({ equipmentId: z.uuid().optional() }).optional())
    .query(async ({ ctx, input }) => q.listStockMovements(await q.accountIdFor(ctx.user.id), input?.equipmentId)),

  movementTotals: protectedProcedure.query(async ({ ctx }) => q.stockMovementTotals(await q.accountIdFor(ctx.user.id))),

  movementReport: protectedProcedure
    .input(
      z.object({
        equipmentId: z.uuid(),
        startDateBS: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
        endDateBS: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
      }),
    )
    .query(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const report = await q.stockMovementReport(accountId, input.equipmentId);
      if (!report) throw new TRPCError({ code: "NOT_FOUND", message: "Equipment not found." });
      const hasFilter = !!(input.startDateBS || input.endDateBS);
      const range = hasFilter
        ? resolveBsRange({ startDateBS: input.startDateBS ?? null, endDateBS: input.endDateBS ?? null })
        : null;
      return { ...report, range };
    }),
});

const ordersRouter = router({
  checkDuplicate: protectedProcedure
    .input(z.object({ customerId: z.uuid(), items: z.array(orderItemSchema).min(1) }))
    .query(async ({ ctx, input }) => {
      const accountId = await q.accountIdFor(ctx.user.id);
      const dup = await q.findDuplicateOrder(accountId, input.customerId, input.items);
      return {
        duplicate: dup !== null,
        orderId: dup?.id ?? null,
        status: dup?.status ?? null,
        orderDateAd: dup?.orderDateAd ?? null,
        message: dup ? q.DUPLICATE_ORDER_MESSAGE : null,
      };
    }),

  list: protectedProcedure
    .input(z.object({ status: z.string().optional() }).optional())
    .query(async ({ ctx, input }) => {
      const accountId = await q.accountIdFor(ctx.user.id);
      const profile = await q.getProfile(ctx.user.id);
      const driver = profile?.role === "driver" ? await resolveDriver(accountId, ctx.user.id) : null;
      const baseOrders = await q.listOrders(accountId, { driverId: driver?.id ?? null, status: input?.status });
      const linesByOrder = await q.listOrderLinesForOrders(
        accountId,
        baseOrders.map((o) => o.id),
      );
      return baseOrders.map((o) => {
        const lines = linesByOrder.get(o.id) ?? [];
        return { ...o, lines, items: lines };
      });
    }),

  get: protectedProcedure.input(z.object({ id: z.uuid() })).query(async ({ ctx, input }) => {
    const accountId = await q.accountIdFor(ctx.user.id);
    const detail = await q.getOrder(accountId, input.id);
    if (!detail) throw new TRPCError({ code: "NOT_FOUND", message: "Order not found." });
    const profile = await q.getProfile(ctx.user.id);
    if (profile?.role !== "owner" && detail.invoice) {
      return { ...detail, invoice: { ...detail.invoice, subtotal: 0, total: 0, amountDue: 0, hidden: true } };
    }
    return detail;
  }),

  create: protectedProcedure
    .input(
      z.object({
        customerId: z.uuid().optional(),
        newCustomer: z
          .object({ name: z.string().min(1), phone: z.string().optional(), address: z.string().optional() })
          .optional(),
        items: z.array(orderItemSchema).min(1),
        notes: z.string().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const accountId = await q.accountIdFor(ctx.user.id);
      const profile = await q.getProfile(ctx.user.id);
      const driver = profile?.role === "driver" ? await resolveDriver(accountId, ctx.user.id) : null;

      let customerId = input.customerId ?? null;
      if (!customerId) {
        if (!input.newCustomer) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Pick a customer or add a new one." });
        }
        const c = await q.createCustomer({ ownerId: accountId, ...input.newCustomer });
        customerId = c.id;
      }

      const duplicate = await q.findDuplicateOrder(accountId, customerId, input.items);
      if (duplicate) {
        throw new TRPCError({ code: "CONFLICT", message: q.DUPLICATE_ORDER_MESSAGE });
      }

      let vehicleId: string | null = null;
      if (driver) {
        const a = await q.getAssignment(accountId, driver.id, kathmanduToday().ad);
        vehicleId = a?.vehicleId ?? null;
      }

      const created = await q.createOrder({
        ownerId: accountId,
        customerId,
        driverId: driver?.id ?? null,
        vehicleId,
        notes: input.notes ?? null,
        items: input.items,
      });
      void dispatchWebhookEvent(accountId, "order.created", { orderId: created.id, customerId });
      return created;
    }),

  approve: protectedProcedure.input(z.object({ id: z.uuid() })).mutation(async ({ ctx, input }) => {
    await requireOwner(ctx.user.id);
    const accountId = await q.accountIdFor(ctx.user.id);
    const row = await q.setOrderStatus(accountId, input.id, ["pending_approval"], "approved", { approvedAt: new Date() });
    if (!row) throw new TRPCError({ code: "CONFLICT", message: "Order is not awaiting approval." });
    if (!("alreadyApplied" in row && row.alreadyApplied)) {
      await notifyModeAware(accountId, input.id, "approved");
      void dispatchWebhookEvent(accountId, "order.approved", { orderId: input.id });
    }
    return row;
  }),

  reject: protectedProcedure.input(z.object({ id: z.uuid() })).mutation(async ({ ctx, input }) => {
    await requireOwner(ctx.user.id);
    const accountId = await q.accountIdFor(ctx.user.id);
    const row = await q.setOrderStatus(accountId, input.id, ["pending_approval"], "rejected");
    if (!row) throw new TRPCError({ code: "CONFLICT", message: "Order is not awaiting approval." });
    return row;
  }),

  update: protectedProcedure
    .input(
      z.object({
        id: z.uuid(),
        customerId: z.uuid(),
        driverId: z.uuid().nullish(),
        vehicleId: z.uuid().nullish(),
        notes: z.string().max(2000).nullish(),
        orderDateAd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
        items: z.array(orderItemSchema).min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const customers = await q.listCustomers(accountId);
      if (!customers.some((c) => c.id === input.customerId)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Pick a customer from this business." });
      }
      const applied = await q.updatePendingOrder(
        accountId,
        input.id,
        {
          customerId: input.customerId,
          driverId: input.driverId ?? null,
          vehicleId: input.vehicleId ?? null,
          notes: input.notes?.trim() ? input.notes.trim() : null,
          orderDateAd: input.orderDateAd ?? null,
        },
        input.items,
      );
      if (!applied) {
        throw new TRPCError({ code: "CONFLICT", message: "Order is no longer awaiting approval." });
      }
      return { ok: true };
    }),

  lock: protectedProcedure
    .input(
      z.object({
        id: z.uuid(),
        sources: z.array(z.object({ orderItemId: z.uuid(), sourceCustomerId: z.uuid().nullable() })).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const accountId = await q.accountIdFor(ctx.user.id);
      const driver = await resolveDriver(accountId, ctx.user.id);
      if (!driver) throw new TRPCError({ code: "FORBIDDEN", message: "Only a driver can lock an order." });
      const assignment = await q.getAssignment(accountId, driver.id, kathmanduToday().ad);
      const row = await q.lockOrderForDispatch(accountId, input.id, driver.id, assignment?.vehicleId ?? null, input.sources ?? []);
      if (!row || (row as any).ok === false) {
        throw new TRPCError({ code: "CONFLICT", message: "Order not available to dispatch." });
      }
      if (!("alreadyApplied" in row && row.alreadyApplied)) {
        await notifyModeAware(accountId, input.id, "on_transit");
        void dispatchWebhookEvent(accountId, "order.on_transit", { orderId: input.id, driverId: driver.id });
      }
      return row;
    }),

  pickFromOptions: protectedProcedure.input(z.object({ id: z.uuid() })).query(async ({ ctx, input }) => {
    const accountId = await q.accountIdFor(ctx.user.id);
    const options = await q.getPickFromOptions(accountId, input.id);
    if (!options) throw new TRPCError({ code: "NOT_FOUND", message: "Order not found." });
    return options;
  }),

  reverseGeocode: protectedProcedure
    .input(z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) }))
    .query(async ({ input }) => {
      const { reverseGeocode } = await import("./services/geocode");
      return reverseGeocode(input.latitude, input.longitude);
    }),

  dispatch: protectedProcedure
    .input(
      z.object({
        id: z.uuid(),
        delivery: z
          .object({
            status: z.enum(["captured", "unavailable"]),
            latitude: z.number().min(-90).max(90).nullable().optional(),
            longitude: z.number().min(-180).max(180).nullable().optional(),
            accuracy: z.number().nonnegative().nullable().optional(),
            address: z.string().max(500).nullable().optional(),
            capturedAt: z.coerce.date().nullable().optional(),
          })
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const accountId = await q.accountIdFor(ctx.user.id);
      const me = await resolveDriver(accountId, ctx.user.id);
      const res = await q.dispatchOrder(accountId, input.id, me?.id ?? null, await actorNameFor(ctx.user.id, accountId), input.delivery ?? null);
      if (!res.ok) {
        if (res.reason === "not_locker") {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Only the driver who locked this order can dispatch it.",
          });
        }
        if (res.reason === "not_found") throw new TRPCError({ code: "NOT_FOUND", message: "Order not found." });
        throw new TRPCError({ code: "CONFLICT", message: "Order cannot be dispatched." });
      }
      if (!("alreadyApplied" in res && res.alreadyApplied)) {
        await notifyModeAware(accountId, input.id, "delivered");
        void dispatchWebhookEvent(accountId, "order.dispatched", { orderId: input.id, invoice: res.invoice });
      }
      return res;
    }),

  return: protectedProcedure.input(z.object({ id: z.uuid() })).mutation(async ({ ctx, input }) => {
    const accountId = await q.accountIdFor(ctx.user.id);
    const me = await resolveDriver(accountId, ctx.user.id);
    const res = await q.returnOrder(accountId, input.id, { driverId: me?.id ?? null, actorName: await actorNameFor(ctx.user.id, accountId) });
    if (!res.ok) {
      if (res.reason === "not_found") throw new TRPCError({ code: "NOT_FOUND", message: "Order not found." });
      throw new TRPCError({ code: "CONFLICT", message: "Order is not On Rent." });
    }
    if (!("alreadyApplied" in res && res.alreadyApplied)) {
      await notifyModeAware(accountId, input.id, "returned");
      void dispatchWebhookEvent(accountId, "order.returned", { orderId: input.id });
    }
    return res;
  }),

  undoLock: protectedProcedure
    .input(z.object({ id: z.uuid(), reason: z.string().trim().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const res = await q.undoLockForDispatch(accountId, input.id);
      if (!res.ok) {
        if (res.reason === "not_found") throw new TRPCError({ code: "NOT_FOUND", message: "Order not found." });
        if (res.reason === "already_dispatched") {
          throw new TRPCError({
            code: "CONFLICT",
            message: "This order has already been dispatched. Undo the dispatch first, then undo the lock.",
          });
        }
        throw new TRPCError({ code: "CONFLICT", message: "This order is not locked for dispatch." });
      }
      if (res.alreadyApplied) {
        return { ok: true as const, alreadyApplied: true as const, status: res.after.status };
      }
      await q.writeAuditLog({
        ownerId: accountId,
        actorUserId: ctx.user.id,
        actorName: await actorNameFor(ctx.user.id, accountId),
        action: "update",
        entity: "order",
        targetId: input.id,
        targetLabel: res.before.customerName ?? "order",
        summary: `Undid the lock on ${res.before.customerName ?? "the order"} (locked by ${res.before.transitedByName ?? "a driver"}). Reason: ${input.reason}`,
        detail: {
          undo: "lock",
          reason: input.reason,
          before: { status: res.before.status, lockedByDriverId: res.before.lockedByDriverId },
          after: { status: res.after.status, lockedByDriverId: res.after.lockedByDriverId },
        },
      });
      return { ok: true as const, alreadyApplied: false as const, status: res.after.status };
    }),

  undoReturn: protectedProcedure
    .input(z.object({ id: z.uuid(), reason: z.string().trim().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const res = await q.undoReturnFromCustomer(accountId, input.id, input.reason);
      if (!res.ok) {
        if (res.reason === "not_found") throw new TRPCError({ code: "NOT_FOUND", message: "Order not found." });
        throw new TRPCError({
          code: "CONFLICT",
          message: "This order is not marked returned, so there is no return to undo.",
        });
      }
      if (res.alreadyApplied) {
        return { ok: true as const, alreadyApplied: true as const, status: res.after.status, reversedMovements: 0 };
      }
      await q.writeAuditLog({
        ownerId: accountId,
        actorUserId: ctx.user.id,
        actorName: await actorNameFor(ctx.user.id, accountId),
        action: "update",
        entity: "order",
        targetId: input.id,
        targetLabel: res.before.customerName ?? "order",
        summary: `Undid the return on ${res.before.customerName ?? "the order"}. Reason: ${input.reason}. ${res.reversedMovements} stock movement(s) were reversed.`,
        detail: {
          undo: "return",
          reason: input.reason,
          reversedMovements: res.reversedMovements,
          before: { status: res.before.status },
          after: { status: res.after.status },
        },
      });
      return {
        ok: true as const,
        alreadyApplied: false as const,
        status: res.after.status,
        reversedMovements: res.reversedMovements,
      };
    }),
});

const invoicesRouter = router({
  list: protectedProcedure
    .input(z.object({ startDateBS: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(), endDateBS: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish() }).optional())
    .query(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const rows = await q.listInvoices(accountId);
      const hasRange = !!(input?.startDateBS || input?.endDateBS);
      if (!hasRange) return { rows, range: null };
      const range = resolveBsRange({ startDateBS: input?.startDateBS ?? null, endDateBS: input?.endDateBS ?? null });
      return {
        rows: rows.filter((r) => r.invoiceDateAd >= range.fromAd && r.invoiceDateAd <= range.toAd),
        range,
      };
    }),

  get: protectedProcedure.input(z.object({ id: z.uuid() })).query(async ({ ctx, input }) => {
    await requireOwner(ctx.user.id);
    const accountId = await q.accountIdFor(ctx.user.id);
    const all = await q.listInvoices(accountId);
    const inv = all.find((i) => i.id === input.id);
    if (!inv) throw new TRPCError({ code: "NOT_FOUND", message: "Invoice not found." });
    const detail = await q.getOrder(accountId, inv.orderId);
    return { invoice: inv, detail };
  }),
});

const rentalsRouter = router({
  onRent: protectedProcedure.query(async ({ ctx }) => {
    const accountId = await q.accountIdFor(ctx.user.id);
    const rows = await q.listOnRent(accountId);
    const linesByOrder = await q.listOrderLinesForOrders(
      accountId,
      rows.map((r) => r.id),
    );
    return rows.map((r) => ({ ...r, lines: linesByOrder.get(r.id) ?? [] }));
  }),
});

const dashboardRouter = router({
  summary: protectedProcedure.query(async ({ ctx }) => {
    const accountId = await q.accountIdFor(ctx.user.id);
    const profile = await q.getProfile(ctx.user.id);
    const summary = await q.dashboardSummary(accountId);
    if (profile?.role !== "owner") {
      return {
        ...summary,
        invoices: { count: summary.invoices.count, total: 0, amountDue: 0, hidden: true },
        dues: { total: 0, hidden: true },
      };
    }
    const dues = await q.customerDueMap(accountId);
    let total = 0;
    for (const v of dues.values()) total += v;
    return { ...summary, dues: { total: Math.round((total + Number.EPSILON) * 100) / 100, hidden: false } };
  }),
});

const usersRouter = router({
  list: protectedProcedure.query(async ({ ctx }) => {
    await requireOwner(ctx.user.id);
    const accountId = await q.accountIdFor(ctx.user.id);
    const profiles = await q.listProfiles(accountId);
    const drivers = await q.listDrivers(accountId);
    return profiles.map((p) => ({
      userId: p.userId,
      role: p.role,
      displayName: p.displayName,
      phone: p.phone,
      username: p.username,
      driverId: drivers.find((d) => d.userId === p.userId)?.id ?? null,
    }));
  }),

  createDriver: protectedProcedure
    .input(
      z.object({
        email: z.string().optional(),
        username: z.string().optional(),
        password: z.string().min(8),
        name: z.string().min(1),
        phone: z.string().optional(),
        licenseNo: z.string().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const email = input.email?.trim() || null;
      const username = input.username?.trim().toLowerCase() || null;
      const phone = input.phone?.trim() || null;

      if (!email && !username && !phone) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Give the driver a username, phone number or email so they can log in.",
        });
      }

      if (username && (await q.isUsernameTaken(username))) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `The username "${username}" is already taken. Choose another.`,
        });
      }

      const loginEmail = email ?? `${username ?? phone}@driver.local`;
      const user = await registerLocalUser(loginEmail, input.password, input.name);
      await q.createDriverProfile({ userId: user.id, ownerId: accountId, displayName: input.name, phone, username });
      const driver = await q.createDriverRow({ ownerId: accountId, name: input.name, phone, licenseNo: input.licenseNo ?? null, userId: user.id });
      return { userId: user.id, driverId: driver.id, email: user.email, username, loginId: username ?? user.email };
    }),
});

const filesRouter = router({
  uploadUrl: protectedProcedure
    .input(z.object({ name: z.string().min(1), contentType: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const key = `${crypto.randomUUID()}-${sanitizeBasename(input.name)}`;
      const { uploadUrl, publicPath } = await storagePutUrl(key, input.contentType, { ownerId: ctx.user.id });
      return { key, uploadUrl, publicPath };
    }),

  commit: protectedProcedure
    .input(z.object({ key: z.string().min(1), name: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      return storageCommit(input.key, { ownerId: ctx.user.id, name: input.name });
    }),

  list: protectedProcedure.query(({ ctx }) => storageListByOwner(ctx.user.id)),

  remove: protectedProcedure
    .input(z.object({ key: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      try {
        return await storageDeleteOwned(ctx.user.id, input.key);
      } catch (e) {
        if (e instanceof StorageError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: e.message });
        }
        throw e;
      }
    }),
});

const trackingRouter = router({
  ping: protectedProcedure
    .input(
      z.object({
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
        accuracy: z.number().min(0).nullable().optional(),
        speed: z.number().nullable().optional(),
        heading: z.number().nullable().optional(),
        recordedAt: z.string().datetime().nullable().optional(),
        orderId: z.uuid().nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const accountId = await q.accountIdFor(ctx.user.id);
      const profile = await q.getProfile(ctx.user.id);
      if (profile?.role !== "driver") throw new TRPCError({ code: "FORBIDDEN" });
      const driver = await resolveDriver(accountId, ctx.user.id);
      if (!driver) throw new TRPCError({ code: "FORBIDDEN" });

      const trip = await q.driverActiveTrip(accountId, driver.id);
      if (!trip) throw new TRPCError({ code: "CONFLICT" });
      const orderId = input.orderId && input.orderId === trip.orderId ? input.orderId : trip.orderId;

      const row = await q.recordTripLocation({
        ownerId: accountId,
        driverId: driver.id,
        orderId,
        latitude: input.latitude,
        longitude: input.longitude,
        accuracy: input.accuracy ?? null,
        speed: input.speed ?? null,
        heading: input.heading ?? null,
        recordedAt: input.recordedAt ? new Date(input.recordedAt) : null,
      });
      return { ok: true, id: row?.id ?? null, orderId };
    }),

  live: protectedProcedure.query(async ({ ctx }) => {
    await requireOwner(ctx.user.id);
    const accountId = await q.accountIdFor(ctx.user.id);
    const [markers, trips] = await Promise.all([q.latestDriverLocations(accountId), q.activeTrips(accountId)]);
    return { markers, trips, at: new Date().toISOString() };
  }),

  board: protectedProcedure.query(async ({ ctx }) => {
    await requireOwner(ctx.user.id);
    return q.trackingBoard(await q.accountIdFor(ctx.user.id));
  }),

  history: protectedProcedure.input(z.object({ orderId: z.uuid() })).query(async ({ ctx, input }) => {
    await requireOwner(ctx.user.id);
    const accountId = await q.accountIdFor(ctx.user.id);
    const detail = await q.getOrder(accountId, input.orderId);
    if (!detail) throw new TRPCError({ code: "NOT_FOUND" });
    const points = await q.tripHistory(accountId, input.orderId);
    return { points, order: detail.order };
  }),

  trips: protectedProcedure
    .input(z.object({ startDateBS: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(), endDateBS: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish() }).optional())
    .query(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const rows = await q.tripsWithHistory(await q.accountIdFor(ctx.user.id));
      const hasRange = !!(input?.startDateBS || input?.endDateBS);
      if (!hasRange) return { rows, range: null };
      const range = resolveBsRange({ startDateBS: input?.startDateBS ?? null, endDateBS: input?.endDateBS ?? null });
      return {
        rows: rows.filter((r) => {
          const ad = r.orderDateAd;
          return ad != null && ad >= range.fromAd && ad <= range.toAd;
        }),
        range,
      };
    }),

  myTrip: protectedProcedure.query(async ({ ctx }) => {
    const accountId = await q.accountIdFor(ctx.user.id);
    const profile = await q.getProfile(ctx.user.id);
    if (profile?.role !== "driver") return { trip: null, lastPingAt: null };
    const driver = await resolveDriver(accountId, ctx.user.id);
    if (!driver) return { trip: null, lastPingAt: null };
    const trip = await q.driverActiveTrip(accountId, driver.id);
    const lastPingAt = await q.lastPingAt(accountId, driver.id);
    return { trip, lastPingAt };
  }),

  setCustomerLocation: protectedProcedure
    .input(z.object({ customerId: z.uuid(), latitude: z.number().min(-90).max(90).nullable(), longitude: z.number().min(-180).max(180).nullable() }))
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      return q.setCustomerLocation(accountId, input.customerId, input.latitude, input.longitude);
    }),
});

const smsRouter = router({
  status: protectedProcedure.query(async ({ ctx }) => {
    await requireOwner(ctx.user.id);
    const accountId = await q.accountIdFor(ctx.user.id);
    const summary = await q.smsNotificationSummary(accountId);
    return {
      configured: smsPasalConfigured(),
      missing: missingSmsPasalVars(),
      summary,
    };
  }),

  test: protectedProcedure
    .input(
      z.object({
        to: z.string().trim().min(1).max(40),
        kind: z.enum(["test", "festive"]).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      return sendTestSms(accountId, input.to, input.kind ?? "test");
    }),

  log: protectedProcedure
    .input(z.object({ limit: z.number().int().min(1).max(500).optional() }).optional())
    .query(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      return q.listSmsNotifications(accountId, input?.limit ?? 100);
    }),

  events: protectedProcedure.query(() => SMS_EVENTS),

  messageOptions: protectedProcedure.query(async ({ ctx }) => {
    await requireOwner(ctx.user.id);
    const accountId = await q.accountIdFor(ctx.user.id);
    const [mode, customers] = await Promise.all([
      q.getMessageMode(accountId),
      q.listCustomersForMessaging(accountId),
    ]);
    return {
      mode,
      modes: MESSAGE_MODES,
      customers,
      dialableCount: customers.filter((c) => c.dialable).length,
    };
  }),

  setMessageMode: protectedProcedure
    .input(z.object({ mode: z.enum(MESSAGE_MODES) }))
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const mode = await q.setMessageMode(accountId, input.mode);
      return { mode };
    }),

  sendCustom: protectedProcedure
    .input(
      z.object({
        customerIds: z.array(z.uuid()).min(1).max(500),
        message: z.string().trim().min(1).max(MAX_CUSTOM_MESSAGE_LENGTH),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      return sendCustomMessageToCustomers(accountId, input.customerIds, input.message);
    }),
});

const integrationsRouter = router({
  list: protectedProcedure.query(async ({ ctx }) => {
    await requireOwner(ctx.user.id);
    const accountId = await q.accountIdFor(ctx.user.id);
    const [keys, hooks] = await Promise.all([
      q.listApiKeys(accountId),
      q.listWebhooks(accountId),
    ]);
    return {
      keys,
      webhooks: hooks,
      availableEvents: WEBHOOK_EVENTS,
    };
  }),

  createKey: protectedProcedure
    .input(
      z.object({
        name: z.string().trim().min(1, "Give this API key a name.").max(100),
        scopes: z.enum(["read", "read,write"]).default("read"),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const rawSecret = `erm_live_${randomBytes(24).toString("hex")}`;
      const keyPrefix = rawSecret.slice(0, 14);
      const keyHash = createHash("sha256").update(rawSecret).digest("hex");

      const row = await q.createApiKeyRow({
        ownerId: accountId,
        name: input.name,
        keyPrefix,
        keyHash,
        scopes: input.scopes,
      });

      await q.writeAuditLog({
        ownerId: accountId,
        actorUserId: ctx.user.id,
        actorName: await actorNameFor(ctx.user.id, accountId),
        action: "create",
        entity: "api_key",
        targetId: row.id,
        targetLabel: `${row.name} (${row.keyPrefix}…)`,
        summary: `Created API key "${row.name}" (${input.scopes}).`,
      });

      return { ...row, rawKey: rawSecret };
    }),

  revokeKey: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const removed = await q.revokeApiKey(accountId, input.id);
      if (!removed) throw new TRPCError({ code: "NOT_FOUND", message: "API key not found." });

      await q.writeAuditLog({
        ownerId: accountId,
        actorUserId: ctx.user.id,
        actorName: await actorNameFor(ctx.user.id, accountId),
        action: "delete",
        entity: "api_key",
        targetId: input.id,
        targetLabel: `${removed.name} (${removed.keyPrefix}…)`,
        summary: `Revoked API key "${removed.name}".`,
      });
      return { ok: true };
    }),

  createWebhook: protectedProcedure
    .input(
      z.object({
        name: z.string().trim().min(1).max(100),
        url: z.string().url("Enter a valid https:// or http:// endpoint URL."),
        events: z.array(z.enum(WEBHOOK_EVENTS)).min(1, "Select at least one event."),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const secret = `whsec_${randomBytes(24).toString("hex")}`;
      const row = await q.createWebhookRow({
        ownerId: accountId,
        name: input.name,
        url: input.url,
        secret,
        events: input.events.join(","),
      });

      await q.writeAuditLog({
        ownerId: accountId,
        actorUserId: ctx.user.id,
        actorName: await actorNameFor(ctx.user.id, accountId),
        action: "create",
        entity: "webhook",
        targetId: row.id,
        targetLabel: `${row.name} (${row.url})`,
        summary: `Created webhook "${row.name}" for ${input.events.join(", ")}.`,
      });
      return row;
    }),

  toggleWebhook: protectedProcedure
    .input(z.object({ id: z.uuid(), isActive: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const row = await q.toggleWebhookRow(accountId, input.id, input.isActive);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Webhook not found." });
      return row;
    }),

  deleteWebhook: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      await requireOwner(ctx.user.id);
      const accountId = await q.accountIdFor(ctx.user.id);
      const removed = await q.deleteWebhookRow(accountId, input.id);
      if (!removed) throw new TRPCError({ code: "NOT_FOUND", message: "Webhook not found." });

      await q.writeAuditLog({
        ownerId: accountId,
        actorUserId: ctx.user.id,
        actorName: await actorNameFor(ctx.user.id, accountId),
        action: "delete",
        entity: "webhook",
        targetId: input.id,
        targetLabel: removed.name,
        summary: `Deleted webhook "${removed.name}".`,
      });
      return { ok: true };
    }),
});

export const appRouter = router({
  auth: authRouter,
  account: accountRouter,
  customers: customersRouter,
  receipts: receiptsRouter,
  vehicles: vehiclesRouter,
  drivers: driversRouter,
  assignments: assignmentsRouter,
  equipment: equipmentRouter,
  orders: ordersRouter,
  invoices: invoicesRouter,
  rentals: rentalsRouter,
  dashboard: dashboardRouter,
  users: usersRouter,
  tracking: trackingRouter,
  files: filesRouter,
  sms: smsRouter,
  integrations: integrationsRouter,
  admin: adminRouter,
});

export type AppRouter = typeof appRouter;

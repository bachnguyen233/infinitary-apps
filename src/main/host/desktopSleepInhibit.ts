import { existsSync } from "node:fs";
import { join } from "node:path";
import koffi from "koffi";
import { secretNativeCall } from "./linuxSecretCustody";

/**
 * The desktop's own block on idle sleep, asked over the session bus
 * (docs/helper.md, "Staying awake while it works"): GNOME's session manager,
 * which Cinnamon, MATE and others also answer as, with its suspend flag
 * alone, or the freedesktop power service KDE and Xfce answer. These are the
 * two services a desktop's idle sleep obeys, and the calls Electron's
 * `prevent-app-suspension` makes; that blocker is not used because on Linux
 * it also suspends the screen saver, which keeps the display on, and never
 * says whether a desktop took it.
 */
export type DesktopInhibitHold = {
  /** Whether the service that took it still runs, so the block still stands. */
  standing(): Promise<boolean>;
  release(): Promise<void>;
};

export type DesktopInhibitor = {
  /** Takes the block; undefined where no desktop service took one. */
  take(): Promise<DesktopInhibitHold | undefined>;
};

type InhibitService = {
  name: string;
  path: string;
  interface: string;
  release: string;
  /** Its arguments: the app and the reason, with GNOME's window and flags. */
  gnome: boolean;
};

const SERVICES: readonly InhibitService[] = [
  {
    name: "org.gnome.SessionManager",
    path: "/org/gnome/SessionManager",
    interface: "org.gnome.SessionManager",
    // i18n-exempt: a D-Bus method name
    release: "Uninhibit",
    gnome: true,
  },
  {
    name: "org.freedesktop.PowerManagement",
    path: "/org/freedesktop/PowerManagement/Inhibit",
    interface: "org.freedesktop.PowerManagement.Inhibit",
    release: "UnInhibit",
    gnome: false,
  },
];

/** `GSM_INHIBITOR_FLAG_SUSPEND`: suspending the session, never marking it idle, which would keep the display on. */
const GNOME_INHIBIT_SUSPEND = 4;
/** `G_DBUS_CALL_FLAGS_NO_AUTO_START`: a service that is not running is no desktop to ask. */
const NO_AUTO_START = 1;
/** `G_DBUS_CONNECTION_FLAGS_AUTHENTICATION_CLIENT | MESSAGE_BUS_CONNECTION`. */
const BUS_CLIENT = 1 | 8;

/**
 * The session bus's address, or undefined where this user has none. GIO's
 * own lookup is not used: with a display and no bus it starts a bus.
 */
export function sessionBusAddress(env: NodeJS.ProcessEnv): string | undefined {
  const named = env.DBUS_SESSION_BUS_ADDRESS;
  if (named) return named.startsWith("autolaunch:") ? undefined : named;
  if (!env.XDG_RUNTIME_DIR) return undefined;
  const socket = join(env.XDG_RUNTIME_DIR, "bus");
  return existsSync(socket) ? `unix:path=${socket}` : undefined;
}

type Bus = {
  /** One call, its first answered value read as a number or a text; undefined when it was refused. */
  ask(
    to: { name: string; path: string; interface: string },
    method: string,
    args: readonly (string | number)[],
    answer: "(u)" | "(s)" | null,
  ): Promise<number | string | undefined>;
  close(): Promise<void>;
};

const isNull = (pointer: unknown) => pointer == null || pointer === 0n || pointer === 0;

let native: ReturnType<typeof bindGio> | undefined;

function bindGio() {
  const glib = koffi.load("libglib-2.0.so.0");
  const gio = koffi.load("libgio-2.0.so.0");
  const objects = koffi.load("libgobject-2.0.so.0");
  const outError = koffi.out(koffi.pointer("void *"));
  // i18n-exempt: C declarations, read by no one
  return {
    connect: gio.func("g_dbus_connection_new_for_address_sync", "void *", [
      "const char *",
      "int",
      "void *",
      "void *",
      outError,
    ]),
    call: gio.func("g_dbus_connection_call_sync", "void *", [
      "void *",
      "const char *",
      "const char *",
      "const char *",
      "const char *",
      "void *",
      "void *",
      "int",
      "int",
      "void *",
      outError,
    ]),
    close: gio.func("g_dbus_connection_close_sync", "int", ["void *", "void *", "void *"]),
    unref: objects.func("g_object_unref", "void", ["void *"]),
    errorFree: glib.func("g_error_free", "void", ["void *"]),
    typeNew: glib.func("g_variant_type_new", "void *", ["const char *"]),
    typeFree: glib.func("g_variant_type_free", "void", ["void *"]),
    text: glib.func("g_variant_new_string", "void *", ["const char *"]),
    number: glib.func("g_variant_new_uint32", "void *", ["uint32"]),
    tuple: glib.func("g_variant_new_tuple", "void *", ["void **", "size_t"]),
    sink: glib.func("g_variant_ref_sink", "void *", ["void *"]),
    child: glib.func("g_variant_get_child_value", "void *", ["void *", "size_t"]),
    readText: glib.func("g_variant_get_string", "const char *", ["void *", "void *"]),
    readNumber: glib.func("g_variant_get_uint32", "uint32", ["void *"]),
    variantUnref: glib.func("g_variant_unref", "void", ["void *"]),
  };
}

/** A connection of this block's own, so closing it, or this process's end, lets the desktop drop the block. */
async function openBus(address: string): Promise<Bus | undefined> {
  native ??= bindGio();
  const gio = native;
  const error: [unknown] = [null];
  const bus = await secretNativeCall(gio.connect, address, BUS_CLIENT, null, null, error);
  if (!isNull(error[0])) gio.errorFree(error[0]);
  if (isNull(bus)) return undefined;
  // One call at a time, and none after the close: each runs on a worker
  // thread with the bare pointer the close frees.
  let last: Promise<unknown> = Promise.resolve();
  let closed = false;
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const done = last.then(run);
    last = done.catch(() => {});
    return done;
  };
  const askNow: Bus["ask"] = async (to, method, args, answer) => {
    if (closed) return undefined;
    const params = gio.sink(
      gio.tuple(
        args.map((arg) => (typeof arg === "string" ? gio.text(arg) : gio.number(arg))),
        args.length,
      ),
    );
    const type = answer ? gio.typeNew(answer) : null;
    const failed: [unknown] = [null];
    try {
      const said = await secretNativeCall(
        gio.call,
        bus,
        to.name,
        to.path,
        to.interface,
        method,
        params,
        type,
        NO_AUTO_START,
        -1,
        null,
        failed,
      );
      if (!isNull(failed[0])) gio.errorFree(failed[0]);
      if (isNull(said)) return undefined;
      try {
        if (!answer) return 0;
        const value = gio.child(said, 0);
        try {
          return answer === "(u)"
            ? (gio.readNumber(value) as number)
            : (gio.readText(value, null) as string);
        } finally {
          gio.variantUnref(value);
        }
      } finally {
        gio.variantUnref(said);
      }
    } finally {
      if (type) gio.typeFree(type);
      gio.variantUnref(params);
    }
  };
  return {
    ask: (...asked) => inTurn(() => askNow(...asked)),
    close: () =>
      inTurn(async () => {
        if (closed) return;
        closed = true;
        await secretNativeCall(gio.close, bus, null, null).catch(() => {});
        gio.unref(bus);
      }),
  };
}

const BUS_ITSELF = {
  name: "org.freedesktop.DBus",
  path: "/org/freedesktop/DBus",
  interface: "org.freedesktop.DBus",
};

export function desktopInhibitor(
  env: NodeJS.ProcessEnv,
  words: { app: string; reason: string },
): DesktopInhibitor {
  return {
    take: async () => {
      const address = sessionBusAddress(env);
      const bus = address ? await openBus(address) : undefined;
      if (!bus) return undefined;
      const ownerOf = (name: string) => bus.ask(BUS_ITSELF, "GetNameOwner", [name], "(s)");
      try {
        for (const service of SERVICES) {
          const owner = await ownerOf(service.name);
          if (owner === undefined) continue;
          const cookie = await bus.ask(
            service,
            // i18n-exempt: a D-Bus method name
            "Inhibit",
            service.gnome
              ? [words.app, 0, words.reason, GNOME_INHIBIT_SUSPEND]
              : [words.app, words.reason],
            "(u)",
          );
          if (cookie === undefined) continue;
          return {
            standing: async () => (await ownerOf(service.name)) === owner,
            release: async () => {
              await bus.ask(service, service.release, [cookie], null);
              await bus.close();
            },
          };
        }
      } catch (error) {
        await bus.close();
        throw error;
      }
      await bus.close();
      return undefined;
    },
  };
}

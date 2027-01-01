// =============================================================================
// File        : dvpm.ts
// Author      : yukimemi
// Last Change : 2026/01/03 00:28:33.
// =============================================================================

import * as autocmd from "@denops/std/autocmd";
import * as buffer from "@denops/std/buffer";
import * as fn from "@denops/std/function";
import * as mapping from "@denops/std/mapping";
import * as op from "@denops/std/option";
import * as vars from "@denops/std/variable";
import type { Denops } from "@denops/std";
import type { OpenOptions } from "@denops/std/buffer";
import { Plugin } from "./plugin.ts";
import { Semaphore } from "@core/asyncutil";
import { batch } from "@denops/std/batch";
import { cache, convertUrl, notify, toRtpKey } from "./util.ts";
import { echo, execute } from "@denops/std/helper";
import { logger } from "./logger.ts";
import { sprintf } from "@std/fmt/printf";
import {
  BoolSchema,
  type CmdParams,
  CommandSchema,
  type DvpmOption,
  DvpmOptionSchema,
  KeyMapSchema,
  LoadArgsSchema,
  type LoadType,
  type Plug,
  type ProfileData,
} from "./types.ts";
import { type } from "arktype";

const LIST_SPACE = 3;
const SEP = " : ";
const COL_WIDTH_BOOL = 7;

/**
 * Dvpm class is the main manager for Vim/Neovim plugins.
 */
export class Dvpm {
  #semaphore: Semaphore;
  #cacheScript: string[] = [];
  #installLogs: string[] = [];
  #updateLogs: string[] = [];
  #loading = new Set<string>();

  /**
   * Whether a plugin was installed or updated during the current session.
   */
  public isAnyPluginChanged = false;

  /**
   * List of managed plugins.
   */
  public plugins: Plugin[] = [];

  /**
   * Total elapsed time for processing in milliseconds.
   */
  public totalElaps = 0;

  /**
   * Creates a new Dvpm instance.
   *
   * @param denops - Denops instance.
   * @param option - Dvpm options.
   */
  constructor(
    public denops: Denops,
    public option: DvpmOption,
  ) {
    this.totalElaps = performance.now();
    this.option = DvpmOptionSchema.assert(this.option);
    this.#semaphore = new Semaphore(type("number").assert(this.option.concurrency));
  }

  /**
   * Creates a new Dvpm instance and starts the plugin management process.
   * This also sets up the necessary Denops dispatcher and Vim commands.
   *
   * @param denops - Denops instance.
   * @param option - Dvpm options.
   * @returns A new Dvpm instance.
   */
  public static async begin(
    denops: Denops,
    option: DvpmOption,
  ): Promise<Dvpm> {
    await autocmd.emit(denops, "User", "DvpmBeginPre");
    logger().debug(`[begin] Dvpm begin start !`);
    const dvpm = new Dvpm(denops, option);
    const name = denops.name.replace(/-/g, "_");

    denops.dispatcher = {
      ...denops.dispatcher,

      async update(url: unknown): Promise<void> {
        if (url) {
          await dvpm.update(type("string").assert(url));
        } else {
          await dvpm.update();
        }
      },

      async checkHealth(): Promise<unknown> {
        return await dvpm.checkHealth();
      },

      async bufWriteCheckHealth(): Promise<void> {
        await dvpm.bufWriteCheckHealth();
      },

      async bufWriteList(): Promise<void> {
        await dvpm.bufWriteList();
      },

      async bufWriteProfile(): Promise<void> {
        await dvpm.bufWriteProfile();
      },

      async load(
        url: unknown,
        loadType: unknown,
        arg: unknown,
        params?: unknown,
      ): Promise<unknown> {
        const args = LoadArgsSchema.assert({ url, loadType, arg, params });
        return await dvpm.load(args.url, args.loadType, args.arg, args.params);
      },
    };

    await execute(
      denops,
      `
        function! s:${name}_notify(method, params) abort
          call denops#plugin#wait_async('${denops.name}', function('denops#notify', ['${denops.name}', a:method, a:params]))
        endfunction
        function! s:${name}_request(method, params) abort
          call denops#plugin#wait('${denops.name}')
          return denops#request('${denops.name}', a:method, a:params)
        endfunction
        function! Dvpm_Internal_Load_${name}(url, lhs) abort
          let l:res = s:${name}_request('load', [a:url, 'keys', a:lhs, {'is_expr': v:true}])
          let l:m = mode()
          if l:m ==# 'no'
            let l:m = 'o'
          elseif l:m ==# 'v' || l:m ==# 'V' || l:m ==# "\<C-v>"
            let l:m = 'x'
          endif
          if maparg(a:lhs, l:m) =~# 'Dvpm_Internal_Load_'
            if l:m ==# 'n'
              execute 'silent! nunmap ' . a:lhs
            elseif l:m ==# 'x'
              execute 'silent! xunmap ' . a:lhs
            elseif l:m ==# 'o'
              execute 'silent! ounmap ' . a:lhs
            endif
          endif
          return empty(l:res) ? a:lhs : l:res
        endfunction
        command! -nargs=? DvpmUpdate call s:${name}_notify('update', [<f-args>])
        command! -nargs=? DvpmList call s:${name}_notify('bufWriteList', [<f-args>])
        command! -nargs=0 DvpmCheckHealth call s:${name}_notify('bufWriteCheckHealth', [])
        command! -nargs=0 DvpmProfile call s:${name}_notify('bufWriteProfile', [])
      `,
    );

    await vars.g.set(denops, "dvpm_plugin_name", denops.name);

    await autocmd.emit(denops, "User", "DvpmBeginPost");
    logger().debug(`[begin] Dvpm begin end !`);
    return dvpm;
  }

  /**
   * Check health of dvpm.
   */
  public async checkHealth(): Promise<
    { type: "ok" | "warn" | "error" | "info"; msg: string }[]
  > {
    const result: { type: "ok" | "warn" | "error" | "info"; msg: string }[] = [];

    // Check environment
    result.push({ type: "info", msg: "Environment check" });
    result.push({ type: "ok", msg: `Denops: ${this.denops.name}` });
    result.push({ type: "ok", msg: `Deno: ${Deno.version.deno}` });
    try {
      const gitVersion = new Deno.Command("git", { args: ["--version"] });
      const output = await gitVersion.output();
      if (output.success) {
        result.push({
          type: "ok",
          msg: `Git: ${new TextDecoder().decode(output.stdout).trim()}`,
        });
      } else {
        result.push({ type: "error", msg: "Git command not found" });
      }
    } catch (e) {
      result.push({ type: "error", msg: `Git command error: ${e}` });
    }

    // Check plugins
    result.push({ type: "info", msg: "Plugin check" });
    const plugins = this.plugins;
    const loaded = plugins.filter((p) => p.info.isLoaded).length;
    const total = plugins.length;
    result.push({ type: "ok", msg: `Total plugins: ${total}` });
    result.push({ type: "ok", msg: `Loaded plugins: ${loaded}` });

    // Check duplicates
    const urlSet = new Set<string>();
    for (const p of plugins) {
      if (urlSet.has(p.info.url)) {
        result.push({ type: "error", msg: `Duplicate plugin defined: ${p.info.url}` });
      }
      urlSet.add(p.info.url);
    }

    // Check dependencies
    for (const p of plugins) {
      if (p.info.dependencies) {
        for (const dep of p.info.dependencies) {
          if (!this.findPlugin(dep)) {
            result.push({
              type: "error",
              msg: `Plugin ${p.info.url} depends on ${dep}, but it is not defined.`,
            });
          }
        }
      }
    }

    if (this.#installLogs.length > 0) {
      result.push({ type: "warn", msg: "Install logs detected. Check :DvpmList" });
    }
    if (this.#updateLogs.length > 0) {
      result.push({ type: "warn", msg: "Update logs detected. Check :DvpmList" });
    }

    return result;
  }

  /**
   * Writes the health check results to a buffer.
   */
  public async bufWriteCheckHealth() {
    const results = await this.checkHealth();
    const lines: string[] = [];

    for (const result of results) {
      let icon = "";
      switch (result.type) {
        case "ok":
          icon = "✅ OK";
          break;
        case "warn":
          icon = "⚠️ WARN";
          break;
        case "error":
          icon = "❌ ERROR";
          break;
        case "info":
          icon = "ℹ️ INFO";
          break;
      }
      lines.push(`${icon} ${result.msg}`);
    }

    await this.bufWrite("dvpm://checkhealth", lines, "markdown");
  }

  private findPlugin(url: string): Plugin | undefined {
    const u = convertUrl(url);
    const p = this.plugins.find((p) => p.info.url === u);
    if (p == undefined) {
      logger().debug(`[findPlugin] ${url} plugin is not found !`);
    }
    return p;
  }

  private maxUrlLen(plugins: Plugin[]): number {
    return plugins.reduce((prev, cur) => prev.plug.url.length < cur.plug.url.length ? cur : prev)
      .plug.url.length;
  }

  private uniqueUrlByIsLoaded(): Plugin[] {
    const map = new Map<string, Plugin>();

    for (const p of this.plugins) {
      const existing = map.get(p.info.url);
      if (!existing) {
        map.set(p.info.url, p);
      } else {
        if (p.info.isLoaded && !existing.info.isLoaded) {
          map.set(p.info.url, p);
        }
      }
    }

    return Array.from(map.values()).sort((a, b) => {
      if (a.info.isLoaded && !b.info.isLoaded) return -1;
      if (!a.info.isLoaded && b.info.isLoaded) return 1;
      return a.info.url.localeCompare(b.info.url);
    });
  }

  private updateCache(plugins: Plugin[]) {
    const pluginMap = new Map(plugins.map((p) => [p.info.url, p]));
    const recursionDepthLimit = 100;

    const enableCache = (url: string, currentDepth: number): void => {
      if (currentDepth > recursionDepthLimit) {
        logger().error(
          `[updateCache] Maximum recursion depth exceeded! Possible circular dependency detected involving ${url}`,
        );
        return;
      }
      const p = pluginMap.get(url);
      if (p == undefined) {
        logger().warn(`[updateCache] Cache dependency error: plugin not found: ${url}`);
        return;
      }
      p.info.cache.enabled = true;
      p.info.dependencies?.forEach((dependency: string) =>
        enableCache(dependency, currentDepth + 1)
      );
    };

    plugins.forEach((p) => {
      if (p.info.cache.enabled) {
        p.info.dependencies?.forEach((dependency: string) => enableCache(dependency, 0));
      }
    });

    return plugins;
  }

  private resolveDependencies(plugins: Plugin[]): Plugin[] {
    const sortedPlugins: Plugin[] = [];
    const seen = new Set<string>();
    const recursionDepthLimit = 100;

    const resolve = (url: string, currentDepth: number): void => {
      if (currentDepth > recursionDepthLimit) {
        logger().error(
          `[resolveDependencies] Maximum recursion depth exceeded! Possible circular dependency detected involving ${url}`,
        );
        return;
      }
      if (seen.has(url)) {
        return;
      }
      const p = this.findPlugin(url);
      if (p == undefined) {
        logger().error(`[resolveDependencies] ${url} is not found in plugin list !`);
        return;
      }
      if (!p.info.enabled) {
        logger().debug(`[resolveDependencies] ${url} is disabled !`);
        return;
      }
      if (p.info.dependencies) {
        p.info.dependencies.forEach((dependency: string) => resolve(dependency, currentDepth + 1));
      }
      sortedPlugins.push(p);
      seen.add(url);
    };

    plugins.forEach((p) => resolve(p.info.url, 0));

    return sortedPlugins;
  }

  private async bufWrite(
    bufname: string,
    data: string[],
    filetype?: string,
    openOptions?: OpenOptions,
  ): Promise<number> {
    const buf = await buffer.open(this.denops, bufname, openOptions);
    await batch(this.denops, async (denops) => {
      await fn.setbufvar(denops, buf.bufnr, "&buftype", "nofile");
      await fn.setbufvar(denops, buf.bufnr, "&swapfile", 0);
      if (filetype) {
        await fn.setbufvar(denops, buf.bufnr, "&filetype", filetype);
      }
      await buffer.replace(
        denops,
        buf.bufnr,
        data.flatMap((l) => l.split(/\r?\n/)),
      );
      await buffer.concrete(denops, buf.bufnr);
    });
    return buf.bufnr;
  }

  private async runPluginTask(
    p: Plugin,
    taskName: "install" | "update",
    task: () => Promise<string[]>,
    logs: string[],
  ) {
    await this.#semaphore.lock(async () => {
      const eventName = taskName === "install" ? "Install" : "Update";
      try {
        await autocmd.emit(this.denops, "User", `DvpmPlugin${eventName}Pre:${p.info.name}`);
        const output = await task();
        if (output.length > 0) {
          this.isAnyPluginChanged = true;
          logs.push(...output);
          if (this.option.notify) {
            await notify(this.denops, output.join("\r"));
          }
        }
      } catch (e) {
        if (e instanceof Error) {
          logger().error(`[${taskName}] ${p.info.url} ${e.message}, ${e.stack}`);
          logs.push(e.message);
          if (this.option.notify) {
            await notify(this.denops, e.message.replace(/\n/g, "\r"));
          }
        }
      } finally {
        if (taskName === "update") {
          await p.build();
        }
        await autocmd.emit(this.denops, "User", `DvpmPlugin${eventName}Post:${p.info.name}`);
      }
    });
  }

  /**
   * Install managed plugins.
   *
   * @param url - If specified, only the plugin with this URL will be installed.
   */
  public async install(url?: string) {
    await autocmd.emit(this.denops, "User", "DvpmInstallPre");
    if (url) {
      const p = this.findPlugin(url);
      if (p == undefined) return;
      await this.runPluginTask(p, "install", () => p.install(), this.#installLogs);
    } else {
      await Promise.all(
        this.plugins.map((p) =>
          this.runPluginTask(p, "install", () => p.install(), this.#installLogs)
        ),
      );
    }
    await autocmd.emit(this.denops, "User", "DvpmInstallPost");
  }

  /**
   * Update managed plugins.
   *
   * @param url - If specified, only the plugin with this URL will be updated.
   */
  public async update(url?: string) {
    await autocmd.emit(this.denops, "User", "DvpmUpdatePre");
    if (this.option.notify) {
      await notify(this.denops, `Update start`);
    } else {
      await echo(this.denops, `Update start`);
    }
    if (url) {
      const p = this.findPlugin(url);
      if (p == undefined) return;
      await this.runPluginTask(p, "update", () => p.update(), this.#updateLogs);
    } else {
      await Promise.all(
        this.plugins.map((p) =>
          this.runPluginTask(p, "update", () => p.update(), this.#updateLogs)
        ),
      );
    }

    if (this.#updateLogs.length > 0) {
      const bufnr = await this.bufWrite("dvpm://update", this.#updateLogs, "diff", {
        opener: "tabedit",
      });
      const winid = await fn.bufwinid(this.denops, bufnr);
      if (winid !== -1) {
        await fn.win_execute(this.denops, winid, "setlocal foldmethod=marker | normal! zM");
      }
    }
    if (this.option.notify) {
      await notify(this.denops, `Update done`);
    } else {
      await echo(this.denops, `Update done`);
    }
    await autocmd.emit(this.denops, "User", "DvpmUpdatePost");
  }

  /**
   * Returns a list of unique plugins, filtered by their load status.
   *
   * @returns List of Plugin instances.
   */
  public list(): Plugin[] {
    return this.uniqueUrlByIsLoaded();
  }

  /**
   * Writes the list of plugins to a special Vim buffer (`dvpm://list`).
   */
  public async bufWriteList() {
    const maxLen = this.maxUrlLen(this.plugins);
    const uniquePlug = this.uniqueUrlByIsLoaded();
    const maxProfileLen = uniquePlug.reduce((max, p) => {
      const len = (p.info.profiles?.join(",") || "").length;
      return len > max ? len : max;
    }, 0);
    const hasProfiles = maxProfileLen > 0;
    const profileHeaderLen = Math.max(maxProfileLen, "profiles".length);

    const columns = [
      {
        label: "url",
        width: maxLen + LIST_SPACE,
        get: (p: Plugin) => p.plug.url,
      },
      {
        label: "isLoaded",
        width: COL_WIDTH_BOOL + 2,
        get: (p: Plugin) => `${p.info.isLoaded}`,
      },
      {
        label: "isInstalled",
        width: COL_WIDTH_BOOL + 4,
        get: (p: Plugin) => `${p.info.isInstalled}`,
      },
      {
        label: "isUpdated",
        width: COL_WIDTH_BOOL + 2,
        get: (p: Plugin) => `${p.info.isUpdated}`,
      },
      {
        label: "isCache",
        width: COL_WIDTH_BOOL,
        get: (p: Plugin) => `${p.info.isCache}`,
      },
      {
        label: "lazy",
        width: COL_WIDTH_BOOL,
        get: (p: Plugin) => `${p.info.lazy.enabled}`,
      },
      {
        label: "clone",
        width: COL_WIDTH_BOOL,
        get: (p: Plugin) => `${p.info.clone}`,
      },
    ];

    if (hasProfiles) {
      columns.push({
        label: "profiles",
        width: profileHeaderLen,
        get: (p: Plugin) => p.info.profiles?.join(",") || "",
      });
    }

    const header = columns.map((c) => sprintf(`%-${c.width}s`, c.label)).join(SEP);
    const separator = columns.map((c) => "-".repeat(c.width)).join(SEP);
    const rows = uniquePlug.map((p) =>
      columns.map((c) => sprintf(`%-${c.width}s`, c.get(p))).join(SEP)
    );

    const rowEndSeparator = columns.map((c) => "-".repeat(c.width)).join(SEP);
    // Length of "url" column + separator + "isLoaded" column
    const countSeparatorLen = columns[0].width + SEP.length + columns[1].width;

    await this.bufWrite("dvpm://list", [
      header,
      separator,
      ...rows,
      rowEndSeparator,
      sprintf(
        `%-${maxLen + LIST_SPACE}s${SEP}%s`,
        `Loaded count`,
        `${uniquePlug.filter((p) => p.info.isLoaded).length}`,
      ),
      sprintf(
        `%-${maxLen + LIST_SPACE}s${SEP}%s`,
        `Not loaded count`,
        `${uniquePlug.filter((p) => !p.info.isLoaded).length}`,
      ),
      rowEndSeparator.slice(0, countSeparatorLen),
      sprintf(
        `%-${maxLen + LIST_SPACE}s${SEP}%s`,
        `Total plugin count`,
        `${uniquePlug.length}`,
      ),
    ]);
  }

  public async uninstall(_url: string) {
    // TODO: Not implemented
  }

  /**
   * Writes the plugin performance profile to a special Vim buffer (`dvpm://profile`).
   * Shows per-plugin timing breakdown with a visual bar chart sorted by total time.
   */
  public async bufWriteProfile() {
    const BAR_WIDTH = 30;
    const allProfiled = this.uniqueUrlByIsLoaded().filter((p) => p.info.profile != null);
    const loaded = allProfiled.filter((p) => p.info.isLoaded);
    const notLoaded = allProfiled.filter((p) => !p.info.isLoaded);

    const fmt = (ms: number) => `${ms.toFixed(1)}ms`;
    const fmtFixed = (ms: number, width: number) => sprintf(`%${width}s`, fmt(ms));

    const maxTotal = loaded.reduce((m, p) => Math.max(m, p.info.profile!.total), 0);
    const bar = (total: number) => {
      const filled = maxTotal > 0 ? Math.round((total / maxTotal) * BAR_WIDTH) : 0;
      return "█".repeat(filled) + "░".repeat(BAR_WIDTH - filled);
    };

    const maxUrlLen = allProfiled.length > 0
      ? allProfiled.reduce((m, p) => Math.max(m, p.plug.url.length), 0)
      : 10;

    const COL_TIME = 9;
    const urlW = Math.max(maxUrlLen, "plugin".length) + LIST_SPACE;

    // Column definitions: label + value extractor
    const cols: { label: string; get: (prof: ProfileData) => string }[] = [
      { label: "total", get: (prof) => fmtFixed(prof.total, COL_TIME) },
      { label: "init", get: (prof) => fmtFixed(prof.init, COL_TIME) },
      { label: "before", get: (prof) => fmtFixed(prof.before, COL_TIME) },
      {
        label: "load",
        get: (prof) =>
          fmtFixed(
            prof.source + prof.sourceAfter + prof.runtimepath + prof.denopsLoad,
            COL_TIME,
          ),
      },
      { label: "after", get: (prof) => fmtFixed(prof.after, COL_TIME) },
      { label: "build", get: (prof) => fmtFixed(prof.build, COL_TIME) },
    ];

    const row = (url: string, values: string[], barStr?: string): string =>
      [sprintf(`%-${urlW}s`, url), ...values, ...(barStr ? [barStr] : [])].join(SEP);

    const headerRow = row(
      "plugin",
      cols.map((c) => sprintf(`%${COL_TIME}s`, c.label)),
      "bar",
    );
    const separatorRow = row(
      "-".repeat(urlW),
      cols.map(() => "-".repeat(COL_TIME)),
      "-".repeat(BAR_WIDTH),
    );

    // Loaded plugins sorted by total time (slowest first)
    const sortedLoaded = [...loaded].sort((a, b) => b.info.profile!.total - a.info.profile!.total);
    const dataRows = sortedLoaded.map((p) => {
      const prof = p.info.profile!;
      return row(p.plug.url, cols.map((c) => c.get(prof)), bar(prof.total));
    });

    const grandTotal = loaded.reduce((s, p) => s + p.info.profile!.total, 0);
    const totalRow = row("Total", [fmtFixed(grandTotal, COL_TIME)]);

    // Lazy plugins not yet loaded — only init hook has run
    const lazyRows = notLoaded.map((p) =>
      row(
        p.plug.url,
        [
          fmtFixed(p.info.profile!.init, COL_TIME),
          ...cols.slice(1).map(() => sprintf(`%${COL_TIME}s`, "-")),
        ],
        "(not loaded)",
      )
    );

    const lines = [
      `DVPM Plugin Performance Profile`,
      `Total profiled load time: ${
        fmt(this.totalElaps)
      }  Loaded: ${loaded.length}  Lazy (not loaded): ${notLoaded.length}`,
      "",
      headerRow,
      separatorRow,
      ...dataRows,
      separatorRow,
      totalRow,
    ];

    if (lazyRows.length > 0) {
      lines.push(
        "",
        `Lazy plugins (not yet loaded) — only init hook measured:`,
        separatorRow,
        ...lazyRows,
        separatorRow,
      );
    }

    await this.bufWrite("dvpm://profile", lines);
  }

  /**
   * Add a plugin to the management list.
   *
   * @param plug - Plugin definition.
   */
  public async add(plug: Plug) {
    try {
      logger().debug(`[add] Add plugin: ${plug.url}`);
      const p = await Plugin.create(
        this.denops,
        plug,
        {
          base: this.option.base,
          profiles: type("string[]").assert(this.option.profiles),
          logarg: type("string[]").assert(this.option.logarg),
          clean: BoolSchema.assert(this.option.clean),
        },
      );
      this.plugins.push(p);
    } catch (e) {
      if (e instanceof Error) {
        logger().error(`[add] ${plug.url} ${e.message}, ${e.stack}`);
      }
    }
  }

  /**
   * Finalizes the plugin management process.
   * This includes resolving dependencies, installing missing plugins,
   * adding to runtimepath, sourcing configurations, and generating cache.
   */
  public async end() {
    try {
      await autocmd.emit(this.denops, "User", "DvpmEndPre");
      logger().debug(`[end] Dvpm end start !`);

      if (this.option.health && !this.findPlugin("yukimemi/dvpm")) {
        await this.add({
          url: "yukimemi/dvpm",
          profiles: this.option.profiles,
        });
      }

      const enabledPlugins = this.resolveDependencies(this.plugins);
      await this.install();

      const isLazy = (p: Plugin) => p.info.lazy.enabled;
      const eagerPluginsSet = new Set<Plugin>();
      const lazyPluginsSet = new Set<Plugin>();

      for (const p of enabledPlugins) {
        if (isLazy(p)) {
          lazyPluginsSet.add(p);
        } else {
          eagerPluginsSet.add(p);
        }
      }

      let changed = true;
      while (changed) {
        changed = false;
        for (const p of lazyPluginsSet) {
          const dependent = Array.from(eagerPluginsSet).find((ep) =>
            ep.info.dependencies.includes(p.info.url)
          );
          if (dependent) {
            lazyPluginsSet.delete(p);
            eagerPluginsSet.add(p);
            changed = true;
          }
        }
      }

      const eagerPlugins = enabledPlugins.filter((p) => eagerPluginsSet.has(p));
      const lazyPlugins = enabledPlugins.filter((p) => lazyPluginsSet.has(p));

      for (const p of enabledPlugins) {
        const _initStart = performance.now();
        await p.init();
        if (this.option.profile) {
          const _initElaps = performance.now() - _initStart;
          p.info.profile = {
            init: _initElaps,
            before: 0,
            runtimepath: 0,
            source: 0,
            denopsLoad: 0,
            after: 0,
            sourceAfter: 0,
            build: 0,
            total: _initElaps,
          };
        }
      }

      logger().debug(`[end] Enable plugins: ${eagerPlugins.map((p) => p.info.url).join(", ")}`);
      logger().debug(`[end] Lazy plugins: ${lazyPlugins.map((p) => p.info.url).join(", ")}`);
      await this.loadPlugins(eagerPlugins);
      await this.fire(lazyPlugins);

      if (await fn.exists(this.denops, "denops_server_addr")) {
        await execute(
          this.denops,
          `
          augroup denops_plugin_internal_startup
            autocmd!
          augroup END
        `,
        );
      }
      logger().debug(`[end] doautocmd VimEnter`);
      await this.denops.cmd(`doautocmd VimEnter`);
      if (this.#installLogs.length > 0) {
        await this.bufWrite("dvpm://install", this.#installLogs, undefined, {
          opener: "tabedit",
        });
      }
      if (this.option.cache) {
        await this.generateCache(enabledPlugins);
      }
      await autocmd.emit(this.denops, "User", "DvpmEndPost");
    } catch (e) {
      if (e instanceof Error) {
        logger().error(`[end] ${e.message}, ${e.stack}`);
      }
    } finally {
      this.totalElaps = performance.now() - this.totalElaps;
      logger().debug(`[end] Dvpm end end ! ${this.totalElaps}`);
    }
  }

  public async load(
    url: string,
    loadType?: LoadType,
    arg?: string,
    params?: CmdParams,
  ): Promise<string | undefined> {
    const p = this.findPlugin(url);
    if (!p) return;
    if (p.info.isLoaded) return;

    const pluginsToLoad: Plugin[] = [];
    const collectDependencies = (plugin: Plugin) => {
      if (plugin.info.isLoaded) return;
      if (plugin.info.dependencies) {
        for (const depUrl of plugin.info.dependencies) {
          const dep = this.findPlugin(depUrl);
          if (dep && !dep.info.isLoaded) {
            collectDependencies(dep);
          }
        }
      }
      if (!pluginsToLoad.includes(plugin)) {
        pluginsToLoad.push(plugin);
      }
    };
    collectDependencies(p);

    if (arg) {
      arg = arg.replace(/<lt>/g, "<");
    }

    try {
      await this.loadPlugins(pluginsToLoad);

      if (loadType === "cmd" && arg) {
        const p = params;
        let cmd = arg;
        if (p) {
          // Construct command with params
          if (p.range && p.range > 0) {
            if (p.line1 && p.line2 && p.line1 !== p.line2) {
              cmd = `${p.line1},${p.line2}${cmd}`;
            } else if (p.line1) {
              cmd = `${p.line1}${cmd}`;
            } else if (p.count && p.count > 0) {
              cmd = `${p.count}${cmd}`;
            }
          }
          if (p.bang) {
            cmd += "!";
          }
          if (p.args) {
            cmd += ` ${p.args}`;
          }
        }
        // Wait for the command to be defined (max 2 seconds)
        for (let i = 0; i < 20; i++) {
          if (await this.denops.call("exists", `:${arg}`) === 2) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        await this.denops.cmd(`if exists(':${arg}') | exe '${cmd}' | endif`);
      }
      if (loadType === "keys" && arg) {
        if (params?.is_expr) {
          // Determine current mode first (needed for mode-aware rhs lookup)
          const modes: mapping.Mode[] = ["o", "x", "n", "v", "s", "i", "c", "t", "l", ""];
          let currentMode: mapping.Mode = "n";
          try {
            const m = type("string").assert(await this.denops.call("mode"));
            if (m.startsWith("no")) {
              currentMode = "o";
            } else if (m === "v" || m === "V" || m === "\x16") {
              currentMode = "x";
            } else if (m === "s" || m === "S" || m === "\x13") {
              currentMode = "s";
            } else if (m.startsWith("i")) {
              currentMode = "i";
            } else if (m.startsWith("c")) {
              currentMode = "c";
            } else if (m === "t") {
              currentMode = "t";
            }
            // Prioritize current mode
            const idx = modes.indexOf(currentMode);
            if (idx > -1) {
              modes.splice(idx, 1);
              modes.unshift(currentMode);
            }
          } catch {
            // Ignore
          }

          // 1. Try to find explicit rhs from config (mode-aware)
          // "v" covers both Visual ("x") and Select ("s"); "" is a wildcard for all modes.
          const lazy = p.info.lazy;
          const keys = Array.isArray(lazy.keys) ? lazy.keys : [lazy.keys];
          let fallbackRhs: string | undefined;
          for (const k of keys) {
            if (k && typeof k !== "string" && k.lhs === arg && k.rhs) {
              if (fallbackRhs === undefined) {
                fallbackRhs = k.rhs;
              }
              const keyModes = Array.isArray(k.mode) ? k.mode : [k.mode ?? "n"];
              if (
                keyModes.includes(currentMode) ||
                keyModes.includes("") ||
                (currentMode === "x" && keyModes.includes("v")) ||
                (currentMode === "s" && keyModes.includes("v"))
              ) {
                return k.rhs;
              }
            }
          }
          if (fallbackRhs !== undefined) {
            return fallbackRhs;
          }

          // 2. Try to find defined mapping from Vim
          for (const mode of modes) {
            try {
              const info = await mapping.read(this.denops, arg, { mode });
              // Avoid returning the same LHS to prevent infinite recursion
              // if the mapping hasn't been updated properly for some reason
              if (info.rhs) {
                if (info.rhs !== arg) {
                  return info.rhs;
                }
              } else {
                // If RHS is empty, it's likely a Lua callback mapping.
                // We cannot return it via <expr>, so we fallback to feedkeys.
                // We return "<Ignore>" to consume the current key press without effect,
                // and let feedkeys trigger the new mapping.
                const feedArg = type("string").assert(
                  await this.denops.call(
                    "eval",
                    `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '"').replace(/</g, "\\<")}"`,
                  ),
                );
                await this.denops.cmd("call feedkeys(keys, 'm')", { keys: feedArg });
                return "<Ignore>";
              }
            } catch {
              // Ignore
            }
          }
          return arg;
        } else {
          const feedArg = type("string").assert(
            await this.denops.call(
              "eval",
              `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '"').replace(/</g, "\\<")}"`,
            ),
          );
          await this.denops.cmd("call feedkeys(keys, 'm')", { keys: feedArg });
        }
      }
      return undefined;
    } finally {
      this.flushLog();
    }
  }

  private async fire(plugins: Plugin[]) {
    const toVimLiteral = (s: string) => `'${s.replace(/'/g, "''").replace(/</g, "<lt>")}'`;
    await batch(this.denops, async (denops) => {
      for (const p of plugins) {
        if (p.info.isLoaded) {
          continue;
        }
        const lazy = p.info.lazy;
        if (lazy.cmd) {
          const cmds = Array.isArray(lazy.cmd) ? lazy.cmd : [lazy.cmd];
          for (const cmd of cmds) {
            let name: string;
            let complete = "file";
            if (typeof cmd === "string") {
              name = cmd;
            } else {
              const c = CommandSchema.assert(cmd);
              name = c.name;
              complete = c.complete ?? "file";
            }
            await denops.cmd(
              `command! -nargs=* -range -bang -complete=${complete} ${name} call denops#notify('${denops.name}', 'load', ['${p.info.url}', 'cmd', '${name}', {'args': <q-args>, 'bang': <q-bang>, 'line1': <line1>, 'line2': <line2>, 'range': <range>, 'count': <count>}])`,
            );
          }
        }
        if (lazy.colorscheme) {
          const colorschemes = Array.isArray(lazy.colorscheme)
            ? lazy.colorscheme
            : [lazy.colorscheme];
          await autocmd.define(
            denops,
            "ColorSchemePre",
            colorschemes,
            `call denops#request('${denops.name}', 'load', ['${p.info.url}', 'colorscheme', '<amatch>'])`,
            { once: true },
          );
        }
        if (lazy.event) {
          const events = Array.isArray(lazy.event) ? lazy.event : [lazy.event];
          await autocmd.define(
            denops,
            events,
            "*",
            `call denops#notify('${denops.name}', 'load', ['${p.info.url}', 'event', '${
              events.join(",")
            }'])`,
            { once: true },
          );
        }
        if (lazy.ft) {
          const fts = Array.isArray(lazy.ft) ? lazy.ft : [lazy.ft];
          await autocmd.define(
            denops,
            "FileType",
            fts,
            `call denops#notify('${denops.name}', 'load', ['${p.info.url}', 'ft', '${
              fts.join(",")
            }'])`,
            { once: true },
          );
        }
        if (lazy.keys) {
          const name = this.denops.name.replace(/-/g, "_");
          const keys = Array.isArray(lazy.keys) ? lazy.keys : [lazy.keys];
          for (const key of keys) {
            if (typeof key === "string") {
              await this.map(
                key,
                `<cmd>call denops#notify('${denops.name}', 'load', ['${p.info.url}', 'keys', ${
                  toVimLiteral(key)
                }])<CR>`,
                { mode: "n" },
              );
            } else {
              const modes = Array.isArray(key.mode) ? key.mode : [key.mode ?? "n"];
              for (const mode of modes) {
                if (mode === "n") {
                  await this.map(
                    key.lhs,
                    `<cmd>call denops#notify('${denops.name}', 'load', ['${p.info.url}', 'keys', ${
                      toVimLiteral(key.lhs)
                    }])<CR>`,
                    {
                      mode,
                      desc: key.desc,
                    },
                  );
                } else {
                  await this.map(
                    key.lhs,
                    `Dvpm_Internal_Load_${name}('${p.info.url}', ${toVimLiteral(key.lhs)})`,
                    {
                      mode,
                      expr: true,
                      remap: true,
                      silent: true,
                      desc: key.desc,
                    },
                  );
                }
              }
            }
          }
        }
      }
    });
  }

  private async loadPlugins(plugins: Plugin[]) {
    try {
      // Batch-add all plugin paths to runtimepath in a single get+set operation.
      // Without this, N plugins would each do a mutex-lock + rtp-get + rtp-set,
      // resulting in 2N RPC round-trips for rtp management alone.
      const newlyAdded = new Set<string>();
      const _batchRtpStart = performance.now();
      await Plugin.mutex.lock(async () => {
        const rtp = (await op.runtimepath.get(this.denops)).split(",");
        const rtpSet = new Set(rtp.map((entry) => toRtpKey(entry)));
        for (const p of plugins) {
          const dstKey = toRtpKey(p.info.dst);
          if (p.info.enabled && !rtpSet.has(dstKey)) {
            newlyAdded.add(p.info.dst);
            rtpSet.add(dstKey);
            rtp.push(p.info.dst);
          }
        }
        if (newlyAdded.size > 0) {
          await op.runtimepath.set(this.denops, rtp.join(","));
        }
      });
      // Distribute batch rtp time equally across newly-added plugins so that
      // profiling reflects real user-perceived cost per plugin.
      const _rtpPerPlugin = newlyAdded.size > 0
        ? (performance.now() - _batchRtpStart) / newlyAdded.size
        : 0;

      for (const p of plugins) {
        try {
          if (p.info.isLoaded || this.#loading.has(p.info.url)) {
            continue;
          }
          this.#loading.add(p.info.url);

          const name = p.info.name;
          logger().debug(`[loadPlugins] ${p.info.url} start !`);
          const _profileStart = performance.now();

          await autocmd.emit(this.denops, "User", `DvpmPluginLoadPre:${name}`);

          const lazy = p.info.lazy;

          // Cleanup CMD proxies
          if (lazy.cmd) {
            const cmds = Array.isArray(lazy.cmd) ? lazy.cmd : [lazy.cmd];
            await batch(this.denops, async (denops) => {
              for (const cmd of cmds) {
                const cmdName = typeof cmd === "string" ? cmd : cmd.name;
                await denops.cmd(
                  `if exists(':${cmdName}') == 2 | exe 'delcommand ${cmdName}' | endif`,
                );
              }
            });
          }

          // Cleanup KEYS proxies: read rhs first (needs return value, can't batch),
          // then batch the unmap calls.
          if (lazy.keys) {
            const keys = type(KeyMapSchema.or("string").array()).assert(
              (Array.isArray(lazy.keys) ? lazy.keys : [lazy.keys]).filter((k) => k !== undefined),
            );
            const toUnmap: Array<{ lhs: string; mode: mapping.Mode }> = [];
            for (const key of keys) {
              if (typeof key === "string") {
                try {
                  const m = await mapping.read(this.denops, key, { mode: "n" });
                  if (m.rhs.includes(`denops#notify('${this.denops.name}', 'load',`)) {
                    toUnmap.push({ lhs: key, mode: "n" });
                  }
                } catch {
                  // Ignore
                }
              } else {
                const modes = Array.isArray(key.mode) ? key.mode : [key.mode ?? "n"];
                for (const mode of modes) {
                  try {
                    const m = await mapping.read(this.denops, key.lhs, { mode });
                    if (
                      m.rhs.includes(`denops#notify('${this.denops.name}', 'load',`) ||
                      m.rhs.includes(`Dvpm_Internal_Load_`)
                    ) {
                      toUnmap.push({ lhs: key.lhs, mode });
                    }
                  } catch {
                    // Ignore
                  }
                }
              }
            }
            if (toUnmap.length > 0) {
              await batch(this.denops, async (denops) => {
                for (const { lhs, mode } of toUnmap) {
                  await mapping.unmap(denops, lhs, { mode });
                }
              });
            }
          }

          // rtp was already updated in the batch phase before this loop.
          const added = newlyAdded.has(p.info.dst);
          const _rtpElaps = added ? _rtpPerPlugin : 0;

          let _beforeElaps = 0;
          let _sourceElaps = 0;
          if (!p.info.isLoaded) {
            const _beforeStart = performance.now();
            await p.before();
            _beforeElaps = performance.now() - _beforeStart;
            if (added) {
              const _sourceStart = performance.now();
              await p.source();
              _sourceElaps = performance.now() - _sourceStart;
            }
          }

          const _denopsStart = performance.now();
          await p.denopsPluginLoad();
          const _denopsElaps = performance.now() - _denopsStart;

          const _afterStart = performance.now();
          await p.after();
          const _afterElaps = performance.now() - _afterStart;

          let _buildElaps = 0;
          if (p.initialClone) {
            const _buildStart = performance.now();
            await p.build();
            _buildElaps = performance.now() - _buildStart;
          }

          // Setup KEYS mappings (Post-load: for explicit mappings)
          if (lazy.keys) {
            const keys = type(KeyMapSchema.or("string").array()).assert(
              (Array.isArray(lazy.keys) ? lazy.keys : [lazy.keys]).filter((k) => k !== undefined),
            );
            await batch(this.denops, async (denops) => {
              for (const key of keys) {
                if (typeof key !== "string" && key.rhs) {
                  const modes = Array.isArray(key.mode) ? key.mode : [key.mode ?? "n"];
                  for (const mode of modes) {
                    await this.map(key.lhs, key.rhs, { ...key, mode }, denops);
                  }
                }
              }
            });
          }

          const _sourceAfterStart = performance.now();
          await p.sourceAfter();
          const _sourceAfterElaps = performance.now() - _sourceAfterStart;

          const _loadElaps = performance.now() - _profileStart;
          p.info.elaps = _loadElaps;
          if (this.option.profile) {
            const _initElaps = p.info.profile?.init ?? 0;
            p.info.profile = {
              init: _initElaps,
              before: _beforeElaps,
              runtimepath: _rtpElaps,
              source: _sourceElaps,
              denopsLoad: _denopsElaps,
              after: _afterElaps,
              sourceAfter: _sourceAfterElaps,
              build: _buildElaps,
              total: _initElaps + _loadElaps,
            };
          }

          p.info.isLoaded = true;
          await autocmd.emit(this.denops, "User", `DvpmPluginLoadPost:${name}`);
        } catch (e) {
          if (e instanceof Error) {
            logger().error(`[loadPlugins] ${p.info.url} ${e.message}, ${e.stack}`);
          }
        } finally {
          this.#loading.delete(p.info.url);
          logger().debug(`[loadPlugins] ${p.info.url} end !`);
        }
      }
    } finally {
      this.flushLog();
    }
  }

  private async generateCache(plugins: Plugin[]) {
    this.#cacheScript = [];
    for (const p of this.updateCache(plugins)) {
      try {
        logger().debug(`[generateCache] ${p.info.url} start !`);
        this.#cacheScript.push(await p.cache());
      } catch (e) {
        if (e instanceof Error) {
          logger().error(`[generateCache] ${p.info.url} ${e.message}, ${e.stack}`);
        }
      } finally {
        logger().debug(`[generateCache] ${p.info.url} end !`);
      }
    }
    logger().debug(`[generateCache] Cache: ${this.option.cache}`);
    this.#cacheScript.unshift(`" This file is generated by dvpm.`);
    const seen = new Set<string>();
    if (
      await cache(this.denops, {
        script: this.#cacheScript.map((s) => s.split(/\r?\n/).map((l) => l.trim())).flat()
          .filter(
            (line) => {
              if (line.match(/^set runtimepath\+=|^source |^luafile /)) {
                if (seen.has(line)) {
                  return false;
                } else {
                  seen.add(line);
                  return true;
                }
              } else if (line.match(/^\s*$/)) {
                return false;
              } else {
                return true;
              }
            },
          ).join("\n"),
        path: type("string").assert(this.option.cache),
      })
    ) {
      logger().debug(`[generateCache] Cache updated: ${this.option.cache}`);
      await autocmd.emit(this.denops, "User", "DvpmCacheUpdated");
    }
  }

  /**
   * Manually update the cache script.
   *
   * @param arg - Cache script and file path.
   * @returns True if cache was updated, false otherwise.
   */
  public async cache(arg: { script: string; path: string }): Promise<boolean> {
    return await cache(this.denops, { script: arg.script, path: arg.path });
  }

  private flushLog() {
    for (const handler of logger().handlers) {
      if ("flush" in handler && typeof handler.flush === "function") {
        handler.flush();
      }
    }
  }

  private async map(
    lhs: string,
    rhs: string,
    opts: mapping.MapOptions & { desc?: string; remap?: boolean },
    denops: Denops = this.denops,
  ) {
    const noremap = opts.remap !== undefined ? !opts.remap : opts.noremap;
    if (denops.meta.host === "nvim") {
      const mode = opts.mode || "n";
      const keysOpts: Record<string, unknown> = {
        remap: !noremap,
        silent: !!opts.silent,
        nowait: !!opts.nowait,
        expr: !!opts.expr,
      };
      if (opts.desc) {
        keysOpts.desc = opts.desc;
      }
      await denops.call(
        "luaeval",
        `vim.keymap.set(_A[1], _A[2], _A[3], _A[4])`,
        [mode, lhs, rhs, keysOpts],
      );
    } else {
      await mapping.map(denops, lhs, rhs, { ...opts, noremap });
    }
  }
}

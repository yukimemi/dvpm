// =============================================================================
// File        : plugin.ts
// Author      : yukimemi
// Last Change : 2026/01/01 21:26:20.
// =============================================================================

import * as fn from "@denops/std/function";
import * as op from "@denops/std/option";
import * as path from "@std/path";
import type { Bool, Plug, PlugInfo, PlugOption, Str } from "./types.ts";
import type { Denops } from "@denops/std";
import { Git } from "./git.ts";
import { PlugInfoSchema, PlugOptionSchema, PlugSchema } from "./types.ts";
import { Semaphore } from "@core/asyncutil";
import {
  buildExecuteCmd,
  cmdOutToString,
  convertUrl,
  executeFile,
  getExecuteStr,
  parseUrl,
  toRtpKey,
} from "./util.ts";
import { batch } from "@denops/std/batch";
import { echo, execute } from "@denops/std/helper";
import { exists, expandGlob } from "@std/fs";
import { logger } from "./logger.ts";
import { type } from "arktype";

/**
 * Plugin class represents a single Vim/Neovim plugin.
 */
export class Plugin {
  static mutex: Semaphore = new Semaphore(1);

  /**
   * Whether the plugin was cloned for the first time in the current session.
   */
  public initialClone: boolean;

  /**
   * Detailed plugin information.
   */
  public info: PlugInfo;

  constructor(
    public denops: Denops,
    public plug: Plug,
    public option: PlugOption,
  ) {
    this.plug = PlugSchema.assert(this.plug);
    this.option = PlugOptionSchema.assert(this.option);
    this.info = PlugInfoSchema.assert({
      name: "",
      ...this.plug,
      // dst must be a string in PlugInfo; resolve Str (function) later in initDst()
      dst: typeof this.plug.dst === "string" ? this.plug.dst : "",
      lazy: this.plug.lazy ?? { enabled: false },
    });
    this.initialClone = false;
  }

  /**
   * Creates a new Plugin instance.
   *
   * @param denops - Denops instance.
   * @param plug - Plugin definition.
   * @param option - Plugin management options.
   * @returns A new Plugin instance.
   */
  public static async create(
    denops: Denops,
    plug: Plug,
    option: PlugOption,
  ): Promise<Plugin> {
    const p = new Plugin(denops, plug, option);

    p.info.url = convertUrl(p.plug.url);
    logger().debug(`[create] url ${p.info.url}`);

    await p.initDst();
    p.info.name = p.plug.name ?? path.basename(p.info.dst);
    await p.initRev();
    await p.initFileFields();
    await p.initEnabled();
    await p.initClone();
    await p.initCache();
    await p.initClean();
    await p.initLazy();
    p.initDependencies();

    return p;
  }

  private async initDst() {
    if (this.plug.dst) {
      if (typeof this.plug.dst === "function") {
        // Function already returns a fully resolved path; skip fn.expand to avoid
        // platform-specific path normalization (e.g. backslash → slash on Windows/Vim).
        this.info.dst = await this.str(this.plug.dst);
      } else {
        this.info.dst = type("string").assert(await fn.expand(this.denops, this.plug.dst));
      }
      logger().debug(`[create] set dst to ${this.info.dst}`);
    } else {
      const { hostname, pathname } = parseUrl(this.info.url);
      this.info.dst = path.join(this.option.base, hostname, pathname);
    }
  }

  private async initRev() {
    if (this.plug.rev) {
      this.info.rev = await this.str(this.plug.rev);
    }
  }

  private async initFileFields() {
    if (this.plug.initFile) {
      this.info.initFile = await this.str(this.plug.initFile);
    }
    if (this.plug.beforeFile) {
      this.info.beforeFile = await this.str(this.plug.beforeFile);
    }
    if (this.plug.afterFile) {
      this.info.afterFile = await this.str(this.plug.afterFile);
    }
    if (this.plug.cache?.initFile) {
      this.info.cache.initFile = await this.str(this.plug.cache.initFile);
    }
    if (this.plug.cache?.beforeFile) {
      this.info.cache.beforeFile = await this.str(this.plug.cache.beforeFile);
    }
    if (this.plug.cache?.afterFile) {
      this.info.cache.afterFile = await this.str(this.plug.cache.afterFile);
    }
  }

  private async initEnabled() {
    this.info.enabled = await this.is(this.info.enabled) &&
      (
        this.option.profiles.length === 0 ||
        (
          this.option.profiles.length > 0 &&
          this.option.profiles.some((profile: string) => this.info.profiles.includes(profile))
        )
      );
  }

  private async initClone() {
    const enabled = await this.is(this.info.enabled);
    this.info.clone = await this.is(enabled || this.info.clone);
  }

  private async initCache() {
    this.info.cache.enabled = await this.is(this.info.cache.enabled);
    if (
      this.info.cache?.init || this.info.cache?.initFile ||
      this.info.cache?.before || this.info.cache?.after || this.info.cache?.beforeFile ||
      this.info.cache?.afterFile
    ) {
      this.info.cache.enabled = true;
    }
  }

  private async initClean() {
    const clean = this.plug.clean !== undefined
      ? this.plug.clean
      : (this.plug.dst !== undefined ? false : this.option.clean);
    this.info.clean = await this.is(clean);
  }

  private async initLazy() {
    const lazy = this.info.lazy;
    if (lazy.cmd || lazy.event || lazy.ft || lazy.keys || lazy.colorscheme) {
      lazy.enabled = true;
    }
    lazy.enabled = await this.is(lazy.enabled ?? false);
  }

  private initDependencies() {
    if (this.info.dependencies.length > 0) {
      this.info.dependencies = this.info.dependencies.map((d: string) => convertUrl(d));
    }

    if (this.info.dependencies.includes(this.info.url)) {
      logger().error(`${this.info.url} is a dependency of itself !`);
    }
  }

  private async is(b: Bool) {
    if (typeof b === "boolean") {
      return b;
    }
    return await b({ denops: this.denops, info: this.info });
  }

  private async str(s: Str): Promise<string> {
    if (typeof s === "string") {
      return s;
    }
    return await s({ denops: this.denops, info: this.info });
  }

  /**
   * Generates cache script for the plugin and its configurations.
   *
   * @returns Cache script string.
   */
  public async cache(): Promise<string> {
    if (!this.info.enabled || !this.info.cache.enabled) {
      return "";
    }
    this.info.isCache = true;
    const cacheStr: string[] = [];
    if (this.info.cache?.init) {
      cacheStr.push(this.info.cache.init);
    }
    if (this.info.cache?.initFile) {
      cacheStr.push(await getExecuteStr(this.denops, this.info.cache.initFile));
    }
    cacheStr.push(`set runtimepath+=${this.info.dst}`);
    if (this.info.cache?.before) {
      cacheStr.push(this.info.cache.before);
    }
    if (this.info.cache?.beforeFile) {
      cacheStr.push(await getExecuteStr(this.denops, this.info.cache.beforeFile));
    }
    for await (const file of expandGlob(`${this.info.dst}/plugin/**/*.vim`)) {
      cacheStr.push(buildExecuteCmd(file.path));
    }
    for await (const file of expandGlob(`${this.info.dst}/plugin/**/*.lua`)) {
      cacheStr.push(buildExecuteCmd(file.path));
    }
    if (this.info.cache?.afterFile) {
      cacheStr.push(await getExecuteStr(this.denops, this.info.cache.afterFile));
    }
    if (this.info.cache?.after) {
      cacheStr.push(this.info.cache.after);
    }
    return cacheStr.join("\n");
  }

  /**
   * Adds the plugin to Vim's runtimepath.
   *
   * @returns True if the plugin was added to runtimepath, false otherwise.
   */
  public async addRuntimepath(): Promise<boolean> {
    let added = false;
    if (!this.info.enabled) {
      return added;
    }
    await Plugin.mutex.lock(async () => {
      const rtp = await op.runtimepath.get(this.denops);
      const dstKey = toRtpKey(this.info.dst);
      if (!rtp.split(",").some((entry) => toRtpKey(entry) === dstKey)) {
        added = true;
        await op.runtimepath.set(this.denops, `${rtp},${this.info.dst}`);
      }
    });
    return added;
  }

  /**
   * Executes the `init` configuration.
   */
  public async init() {
    if (this.info.init) {
      logger().debug(`[init] ${this.info.url} execute init !`);
      await this.info.init({ denops: this.denops, info: this.info });
    }
    if (this.info.initFile) {
      logger().debug(`[init] ${this.info.url} execute initFile !`);
      await executeFile(this.denops, this.info.initFile);
    }
  }

  /**
   * Executes the `before` configuration.
   */
  public async before() {
    if (this.info.before) {
      logger().debug(`[before] ${this.info.url} execute before !`);
      await this.info.before({ denops: this.denops, info: this.info });
    }
    if (this.info.beforeFile) {
      logger().debug(`[before] ${this.info.url} execute beforeFile !`);
      await executeFile(this.denops, this.info.beforeFile);
    }
  }
  /**
   * Executes the `after` configuration.
   */
  public async after() {
    if (this.info.after) {
      logger().debug(`[after] ${this.info.url} execute after !`);
      await this.info.after({ denops: this.denops, info: this.info });
    }
    if (this.info.afterFile) {
      logger().debug(`[after] ${this.info.url} execute afterFile !`);
      await executeFile(this.denops, this.info.afterFile);
    }
  }
  /**
   * Executes the `build` configuration.
   */
  public async build() {
    if (this.info.build) {
      logger().debug(`[build] ${this.info.url} execute build !`);
      await this.info.build({ denops: this.denops, info: this.info });
    }
  }

  /**
   * Sources the plugin's Vim and Lua scripts.
   */
  public async source() {
    await this.sourcePre();
  }
  /**
   * Sources the plugin's configurations that should be executed after adding to runtimepath.
   */
  public async sourceAfter() {
    await this.sourcePost();
  }
  /**
   * Loads Denops plugins included in the plugin.
   */
  public async denopsPluginLoad() {
    const target = `${this.info.dst}/denops/*/main.ts`;
    for await (const file of expandGlob(target)) {
      const name = path.basename(path.dirname(file.path));
      logger().debug(
        `[denopsPluginLoad] ${this.info.url} load name: [${name}], path: [${file.path}] !`,
      );
      await this.denops.call("denops#plugin#load", name, file.path);
      await this.denops.call("denops#plugin#wait", name);
    }
  }

  private async sourcePre() {
    const patterns = [
      `${this.info.dst}/plugin/**/*.vim`,
      `${this.info.dst}/ftdetect/**/*.vim`,
      `${this.info.dst}/plugin/**/*.lua`,
      `${this.info.dst}/ftdetect/**/*.lua`,
    ];
    await batch(this.denops, async (denops) => {
      for (const pattern of patterns) {
        for await (const file of expandGlob(pattern)) {
          logger().debug(`[sourcePre] ${this.info.url} source ${file.path} !`);
          await denops.cmd(buildExecuteCmd(file.path));
        }
      }
    });
  }

  private async sourcePost() {
    const patterns = [
      `${this.info.dst}/after/plugin/**/*.vim`,
      `${this.info.dst}/after/ftdetect/**/*.vim`,
      `${this.info.dst}/after/plugin/**/*.lua`,
      `${this.info.dst}/after/ftdetect/**/*.lua`,
    ];
    await batch(this.denops, async (denops) => {
      for (const pattern of patterns) {
        for await (const file of expandGlob(pattern)) {
          logger().debug(`[sourcePost] ${this.info.url} source ${file.path} !`);
          await denops.cmd(buildExecuteCmd(file.path));
        }
      }
    });
  }

  private async isHelptagsOld(docDir: string) {
    const txts: string[] = [];
    const tags: string[] = [];
    for await (const entry of expandGlob(docDir + "/*.{txt,[a-z][a-z]x}")) {
      txts.push(entry.path);
    }
    for await (const entry of expandGlob(docDir + "/tags{-[a-z][a-z],}")) {
      tags.push(entry.path);
    }
    const txtNewest = Math.max(...txts.map((txt) => Deno.statSync(txt).mtime?.getTime() ?? 0));
    const tagOldest = Math.min(...tags.map((tag) => Deno.statSync(tag).mtime?.getTime() ?? 0));
    return tags.length === 0 || txtNewest > tagOldest;
  }

  /**
   * Generates Vim helptags for the plugin's documentation.
   */
  public async genHelptags() {
    const docDir = path.join(this.info.dst, "doc");
    if (!(await this.isHelptagsOld(docDir))) {
      return;
    }
    const escapeDocDir = await fn.fnameescape(this.denops, docDir);
    logger().debug(`[genHelptags] ${this.info.url} silent! helptags ${escapeDocDir} !`);
    await execute(
      this.denops,
      `silent! helptags ${escapeDocDir}`,
    );
  }

  /**
   * Clones the plugin repository if it doesn't exist.
   *
   * @returns Clone logs.
   */
  public async install(): Promise<string[]> {
    try {
      logger().debug(`[install] ${this.info.url} start !`);

      if (!this.info.clone) {
        return [];
      }

      const gitDir = path.join(this.info.dst, ".git");
      if (await exists(gitDir)) {
        return [];
      }

      const output = await Git.clone(
        this.info.url,
        this.info.dst,
        this.info.rev,
        this.info.depth,
      );
      if (output.success) {
        this.initialClone = true;
        await this.genHelptags();
        this.info.isInstalled = true;
        let returnMsg = `Git clone ${this.info.url}`;
        if (this.info.rev) {
          returnMsg += ` --branch=${this.info.rev}`;
        }
        if (this.info.depth != undefined && this.info.depth > 0) {
          returnMsg += ` --depth=${this.info.depth}`;
        }
        return [returnMsg];
      }
      throw new Error([
        `Failed to clone ${this.info.url}`,
        `stdout:`,
        ...cmdOutToString(output.stdout),
        `stderr:`,
        ...cmdOutToString(output.stderr),
      ].join("\n"));
    } catch (e) {
      if (e instanceof Error) {
        logger().error(`[install] ${this.info.url} ${e.message}, ${e.stack}`);
        throw e;
      }
      throw new Error(`Failed to install ${this.info.url}`);
    } finally {
      logger().debug(`[install] ${this.info.url} end !`);
    }
  }

  /**
   * Updates the plugin repository.
   *
   * @returns Update logs and diffs.
   */
  public async update(): Promise<string[]> {
    try {
      logger().debug(`[update] ${this.info.url} start !`);

      if (!this.info.clone) {
        return [];
      }
      const git = new Git(this.info.dst);
      const beforeRev = await git.getRevision();
      this.info.rev
        ? await echo(this.denops, `Update ${this.info.url}, branch: ${this.info.rev}`)
        : await echo(this.denops, `Update ${this.info.url}`);
      const output = await git.pull(this.info.rev, await this.is(this.info.clean));
      const afterRev = await git.getRevision();
      await this.genHelptags();
      if (output.success) {
        if (beforeRev !== afterRev) {
          this.info.isUpdated = true;
          return await this.generateUpdateLog(git, beforeRev, afterRev);
        }
        return [];
      }
      throw new Error([
        `================================================================================`,
        `Update failed: ${this.info.dst}`,
        `Failed to git pull ${this.info.url}`,
        `--------------------------------------------------------------------------------`,
        `Details: {{{`,
        `stdout:`,
        ...cmdOutToString(output.stdout),
        `stderr:`,
        ...cmdOutToString(output.stderr),
        `}}}`,
        `================================================================================`,
      ].join("\n"));
    } catch (e) {
      if (e instanceof Error) {
        logger().error(`[update] ${this.info.url} ${e.message}, ${e.stack}`);
        throw e;
      }
      throw new Error(`Failed to update ${this.info.url}`);
    } finally {
      logger().debug(`[update] ${this.info.url} end !`);
    }
  }

  private async generateUpdateLog(
    git: Git,
    beforeRev: string,
    afterRev: string,
  ): Promise<string[]> {
    const outputLog = await git.getLog(
      beforeRev,
      afterRev,
      this.option.logarg,
    );
    const outputDiffStat = await git.getDiffStat(
      beforeRev,
      afterRev,
    );
    const outputDiff = await git.getDiff(
      beforeRev,
      afterRev,
    );
    if (outputLog.success) {
      const log = [
        `================================================================================`,
        `Update: ${this.info.dst}`,
        `Old: ${beforeRev}`,
        `New: ${afterRev}`,
        `================================================================================`,
      ];

      if (outputDiffStat.success) {
        log.push(...cmdOutToString(outputDiffStat.stdout));
        log.push(
          `--------------------------------------------------------------------------------`,
        );
      }

      log.push(...cmdOutToString(outputLog.stdout));

      const diff = cmdOutToString(outputDiff.stdout);
      if (outputDiff.success && diff.some((l) => l.length > 0)) {
        log.push(
          `--------------------------------------------------------------------------------`,
        );
        log.push(`Diff details: {{{`);
        log.push(...diff);
        log.push(`}}}`);
      }
      return log;
    }
    throw new Error([
      `================================================================================`,
      `Update failed: ${this.info.dst}`,
      `Failed to git log ${this.info.dst}`,
      `--------------------------------------------------------------------------------`,
      `Details: {{{`,
      `stdout:`,
      ...cmdOutToString(outputLog.stdout),
      `stderr:`,
      ...cmdOutToString(outputLog.stderr),
      `}}}`,
      `================================================================================`,
    ].join("\n"));
  }
}

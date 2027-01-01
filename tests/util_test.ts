// =============================================================================
// File        : util_test.ts
// Author      : yukimemi
// Last Change : 2025/12/31 21:47:09.
// =============================================================================

import { assertEquals } from "@std/assert";

import { convertUrl, parseUrl, toRtpKey } from "../util.ts";

Deno.test({
  name: "convertUrl with repository path",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: () => {
    const actual = convertUrl("vim-jp/vimdoc-ja");
    const expected = "https://github.com/vim-jp/vimdoc-ja";
    assertEquals(actual, expected);
  },
});

Deno.test({
  name: "convertUrl with https URL",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: () => {
    const actual = convertUrl("https://github.com/vim-jp/vimdoc-ja");
    const expected = "https://github.com/vim-jp/vimdoc-ja";
    assertEquals(actual, expected);
  },
});

Deno.test({
  name: "convertUrl with git URL",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: () => {
    const actual = convertUrl("git://github.com/vim-jp/vimdoc-ja");
    const expected = "git://github.com/vim-jp/vimdoc-ja";
    assertEquals(actual, expected);
  },
});

Deno.test({
  name: "parseUrl with https URL",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: () => {
    const actual = parseUrl("https://github.com/yukimemi/dvpm");
    const expected = {
      hostname: "github.com",
      pathname: "/yukimemi/dvpm",
    };
    assertEquals(actual, expected);
  },
});

Deno.test({
  name: "parseUrl with git@ URL",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: () => {
    const actual = parseUrl("git@github.com:yukimemi/dvpm");
    const expected = {
      hostname: "github.com",
      pathname: "/yukimemi/dvpm",
    };
    assertEquals(actual, expected);
  },
});

Deno.test({
  name: "parseUrl with .git suffix",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: () => {
    const actual = parseUrl("https://github.com/yukimemi/dvpm.git");
    const expected = {
      hostname: "github.com",
      pathname: "/yukimemi/dvpm",
    };
    assertEquals(actual, expected);
  },
});

Deno.test({
  name: "toRtpKey ignores the separator on Windows only",
  fn: () => {
    assertEquals(toRtpKey("C:\\a\\b", true), toRtpKey("C:/a/b", true));
    assertEquals(toRtpKey("/a\\b", false), "/a\\b");
  },
});

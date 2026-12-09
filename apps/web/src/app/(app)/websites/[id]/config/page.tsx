"use client";

import React, { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import {
  Plus,
  Trash2,
  Edit,
  Shield,
  RotateCcw,
  ChevronDown,
  Sparkles,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StateView } from "@/components/data/StateView";
import { Switch } from "@/components/ui/switch";
import { Pagination, TableRowsSelect } from "@/components/data/Pagination";
import { paginateArray } from "@/lib/pagination";
import { apiClient } from "@/lib/apiClient";
import type { Website } from "@/mocks/data/websites.mock";
import type {
  FullWebsiteConfig,
  WebsiteRole,
  WebsiteModule,
  BusinessRule,
  MaskedCredential,
  ConfigVersion,
} from "@/mocks/data/configs.mock";
import { useUIStore } from "@/stores/ui.store";
import { useAuthStore } from "@/stores/auth.store";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

// Reusable Slide-over Side Drawer for configuration forms matching CreateTaskDrawer exactly
function ConfigSideDrawer({
  open,
  onClose,
  onSubmit,
  title,
  description,
  submitLabel = "Save",
  loading = false,
  children,
}: {
  open: boolean;
  onClose: () => void;
  onSubmit: (e: React.FormEvent) => void;
  title: string;
  description?: string;
  submitLabel?: string;
  loading?: boolean;
  children: React.ReactNode;
}) {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && open) onClose();
    }
    if (open) {
      document.body.style.overflow = "hidden";
      window.addEventListener("keydown", handleKeyDown);
    }
    return () => {
      document.body.style.overflow = "";
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, onClose]);

  if (!open || !mounted) return null;

  return createPortal(
    <div className="fixed inset-0 z-[100] flex justify-end">
      {/* Blurred Backdrop covering entire screen */}
      <div
        className="fixed inset-0 bg-[var(--overlay-bg)] backdrop-blur-[7px] transition-opacity animate-fade-in"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Slide-over Drawer Panel */}
      <div
        className="relative z-10 w-full max-w-[500px] h-screen bg-[var(--surface)] border-l border-[var(--border)] shadow-2xl flex flex-col justify-between animate-slide-in-right select-text"
        role="dialog"
        aria-modal="true"
      >
        <form
          onSubmit={onSubmit}
          className="h-full flex flex-col justify-between"
        >
          {/* Header & Fields Container (Scrollable) matching CreateTaskDrawer */}
          <div className="px-8 pt-8 pb-4 space-y-5 overflow-y-auto flex-1">
            {/* Header */}
            <div className="flex items-start justify-between pb-1">
              <div>
                <h2 className="text-[20px] font-bold text-[var(--text)] tracking-tight leading-snug flex items-center gap-1.5">
                  <Sparkles className="h-4 w-4 text-[var(--primary)]" /> {title}
                </h2>
                {description && (
                  <p className="text-[13px] text-[var(--text-muted)] mt-0.5">
                    {description}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={onClose}
                className="rounded-[6px] p-1 text-[var(--text-muted)] hover:text-[var(--text)] transition-colors cursor-pointer"
                aria-label="Close"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Form Fields Body */}
            {children}
          </div>

          {/* Bottom Actions matching CreateTaskDrawer */}
          <div className="px-8 py-6 flex items-center justify-end gap-3 bg-[var(--surface)] shrink-0 border-t border-[var(--border)]">
            <button
              type="button"
              onClick={onClose}
              className="h-10 px-5 rounded-lg border border-[var(--border)] text-[var(--text)] bg-[var(--surface)] hover:bg-[var(--hover-subtle)] text-[13px] font-medium transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading}
              className="h-10 px-5 rounded-lg bg-[var(--primary)] hover:bg-[var(--primary-hover)] text-[var(--primary-text)] text-[13px] font-medium transition-colors shadow-none disabled:opacity-50 cursor-pointer flex items-center gap-2"
            >
              {loading ? (
                <>
                  <div className="h-3.5 w-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  <span>Saving...</span>
                </>
              ) : (
                submitLabel
              )}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}

export default function WebsiteConfigPage({
  params,
}: {
  params: { id: string };
}) {
  const { openFormDrawer } = useUIStore();
  const { user } = useAuthStore();
  const canEditConfig = user?.role === "admin" || user?.role === "qa_lead";
  const [website, setWebsite] = useState<Website | null>(null);
  const [config, setConfig] = useState<FullWebsiteConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<
    | "roles"
    | "modules"
    | "auth"
    | "rules"
    | "instructions"
    | "credentials"
  >("credentials");

  // Version note state
  const [versionNote, setVersionNote] = useState("");
  const [rolesPage, setRolesPage] = useState(1);
  const [rolesLimit, setRolesLimit] = useState(10);
  const [modulesPage, setModulesPage] = useState(1);
  const [modulesLimit, setModulesLimit] = useState(10);
  const [credsPage, setCredsPage] = useState(1);
  const [credsLimit, setCredsLimit] = useState(10);

  // Instructions text state
  const [instructionsText, setInstructionsText] = useState("");

  // Auth Flow state
  const [authForm, setAuthForm] = useState({
    authMethod: "Form login (Email / Password)",
    redirectTarget: "/dashboard",
    usernameSelector: 'input[name="username"]',
    passwordSelector: 'input[name="password"]',
    successIndicatorSelector: "body",
    failureMessageSelector: "Invalid credentials. Please try again.",
  });

  // Role Modal state
  const [roleModalOpen, setRoleModalOpen] = useState(false);
  const [editingRole, setEditingRole] = useState<WebsiteRole | null>(null);
  const [roleForm, setRoleForm] = useState({
    name: "",
    description: "",
    landingPath: "/dashboard",
    allowedModules: "Dashboard",
  });

  // Module Modal state
  const [moduleModalOpen, setModuleModalOpen] = useState(false);
  const [editingModule, setEditingModule] = useState<WebsiteModule | null>(
    null,
  );
  const [moduleForm, setModuleForm] = useState({
    name: "",
    path: "",
    expectedHeading: "",
    navigationPath: "Direct URL",
  });

  // Rule Modal state
  const [ruleModalOpen, setRuleModalOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<BusinessRule | null>(null);
  const [ruleForm, setRuleForm] = useState<{
    text: string;
    priority: "P1" | "P2" | "P3";
    isActive: boolean;
  }>({
    text: "",
    priority: "P2",
    isActive: true,
  });

  // Credential Modal state
  const [credModalOpen, setCredModalOpen] = useState(false);
  const [editingCred, setEditingCred] = useState<MaskedCredential | null>(null);
  const [credForm, setCredForm] = useState({
    roleName: "Admin",
    usernameMasked: "",
    secretMasked: "",
  });

  useEffect(() => {
    loadConfig();
  }, [params.id]);

  async function loadConfig() {
    setLoading(true);
    const [data, site] = await Promise.all([
      apiClient.getConfigByWebsiteId(params.id),
      apiClient.getWebsiteById(params.id),
    ]);
    setConfig(data);
    setWebsite(site);
    if (data?.customInstructions) {
      setInstructionsText(data.customInstructions);
    }
    if (data?.authFlow) {
      setAuthForm({
        authMethod:
          data.authFlow.method === "bearer"
            ? "Bearer API Token"
            : data.authFlow.method === "oauth"
              ? "SSO OAuth 2.0 / OIDC"
              : "Form login (Email / Password)",
        redirectTarget: data.authFlow.redirectTarget || "/dashboard",
        usernameSelector: data.authFlow.usernameSelector || "email",
        passwordSelector: data.authFlow.passwordSelector || "password",
        successIndicatorSelector:
          data.authFlow.successIndicatorSelector ||
          "Set-Cookie: sid + HTTP 200",
        failureMessageSelector:
          data.authFlow.failureMessageSelector ||
          "Invalid credentials. Please try again.",
      });
    }
    setLoading(false);
  }

  // Unified save to mockClient & update state
  async function persistConfig(
    updated: Partial<FullWebsiteConfig>,
    summary: string,
  ) {
    if (!config) return;
    try {
      const note = versionNote ? `${summary}: ${versionNote}` : summary;
      const saved = await apiClient.updateConfig(params.id, updated, note);
      setConfig(saved);
      setVersionNote("");
      toast.success(`${summary} saved successfully`);
    } catch {
      toast.error(`Failed to save ${summary}`);
    }
  }

  // Role actions
  function handleOpenAddRole() {
    setEditingRole(null);
    setRoleForm({
      name: "",
      description: "",
      landingPath: "/dashboard",
      allowedModules: "Dashboard",
    });
    setRoleModalOpen(true);
  }

  function handleOpenEditRole(r: WebsiteRole) {
    setEditingRole(r);
    setRoleForm({
      name: r.name,
      description: r.description,
      landingPath: r.landingPath,
      allowedModules: Array.isArray(r.allowedModules)
        ? r.allowedModules.join(", ")
        : r.allowedModules,
    });
    setRoleModalOpen(true);
  }

  async function handleSaveRoleModal(e: React.FormEvent) {
    e.preventDefault();
    if (!config) return;
    const modulesArr = roleForm.allowedModules
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    let newRoles: WebsiteRole[];
    if (editingRole) {
      newRoles = config.roles.map((r) =>
        r.id === editingRole.id
          ? {
              ...r,
              name: roleForm.name,
              description: roleForm.description,
              landingPath: roleForm.landingPath,
              allowedModules: modulesArr,
            }
          : r,
      );
    } else {
      const newRole: WebsiteRole = {
        id: `role-${Date.now()}`,
        name: roleForm.name,
        description: roleForm.description,
        landingPath: roleForm.landingPath,
        allowedModules: modulesArr,
      };
      newRoles = [...config.roles, newRole];
    }
    await persistConfig(
      { roles: newRoles },
      editingRole
        ? `Updated role "${roleForm.name}"`
        : `Added role "${roleForm.name}"`,
    );
    setRoleModalOpen(false);
  }

  async function handleDeleteRole(roleId: string, roleName: string) {
    if (!config) return;
    const newRoles = config.roles.filter((r) => r.id !== roleId);
    await persistConfig({ roles: newRoles }, `Deleted role "${roleName}"`);
  }

  // Module actions
  function handleOpenAddModule() {
    setEditingModule(null);
    setModuleForm({
      name: "",
      path: "",
      expectedHeading: "",
      navigationPath: "Direct URL",
    });
    setModuleModalOpen(true);
  }

  function handleOpenEditModule(m: WebsiteModule) {
    setEditingModule(m);
    setModuleForm({
      name: m.name,
      path: m.path,
      expectedHeading: m.expectedHeading || "",
      navigationPath: m.navigationPath || "Direct URL",
    });
    setModuleModalOpen(true);
  }

  async function handleSaveModuleModal(e: React.FormEvent) {
    e.preventDefault();
    if (!config) return;
    let newMods: WebsiteModule[];
    if (editingModule) {
      newMods = config.modules.map((m) =>
        m.id === editingModule.id ? { ...m, ...moduleForm } : m,
      );
    } else {
      const newMod: WebsiteModule = {
        id: `mod-${Date.now()}`,
        ...moduleForm,
      };
      newMods = [...config.modules, newMod];
    }
    await persistConfig(
      { modules: newMods },
      editingModule
        ? `Updated module "${moduleForm.name}"`
        : `Added module "${moduleForm.name}"`,
    );
    setModuleModalOpen(false);
  }

  async function handleDeleteModule(modId: string, modName: string) {
    if (!config) return;
    const newMods = config.modules.filter((m) => m.id !== modId);
    await persistConfig({ modules: newMods }, `Deleted module "${modName}"`);
  }

  // Auth Flow action
  async function handleSaveAuthFlow() {
    if (!config) return;
    const updatedAuth = {
      ...config.authFlow,
      method: (authForm.authMethod.includes("Bearer")
        ? "bearer"
        : authForm.authMethod.includes("SSO")
          ? "oauth"
          : "form") as any,
      redirectTarget: authForm.redirectTarget,
      usernameSelector: authForm.usernameSelector,
      passwordSelector: authForm.passwordSelector,
      successIndicatorSelector: authForm.successIndicatorSelector,
      failureMessageSelector: authForm.failureMessageSelector,
    };
    await persistConfig({ authFlow: updatedAuth }, "Authentication flow");
  }

  // Rule actions
  function handleOpenAddRule() {
    setEditingRule(null);
    setRuleForm({
      text: "",
      priority: "P2",
      isActive: true,
    });
    setRuleModalOpen(true);
  }

  function handleOpenEditRule(rule: BusinessRule) {
    setEditingRule(rule);
    setRuleForm({
      text: rule.text,
      priority:
        rule.priority === "P1" || rule.priority === "high"
          ? "P1"
          : rule.priority === "P3" || rule.priority === "low"
            ? "P3"
            : "P2",
      isActive: rule.isActive ?? true,
    });
    setRuleModalOpen(true);
  }

  async function handleSaveRuleModal(e: React.FormEvent) {
    e.preventDefault();
    if (!config) return;
    let newRules: BusinessRule[];
    if (editingRule) {
      newRules = config.businessRules.map((r) =>
        r.id === editingRule.id ? { ...r, ...ruleForm } : r,
      );
    } else {
      const newRule: BusinessRule = {
        id: `rule-${Date.now()}`,
        ...ruleForm,
      };
      newRules = [...config.businessRules, newRule];
    }
    await persistConfig(
      { businessRules: newRules },
      editingRule ? "Updated business rule" : "Added business rule",
    );
    setRuleModalOpen(false);
  }

  async function toggleRule(id: string) {
    if (!config) return;
    const newRules = config.businessRules.map((r) =>
      r.id === id ? { ...r, isActive: !r.isActive } : r,
    );
    await persistConfig({ businessRules: newRules }, "Business rules status");
  }

  async function handleDeleteRule(id: string) {
    if (!config) return;
    const newRules = config.businessRules.filter((r) => r.id !== id);
    await persistConfig({ businessRules: newRules }, "Removed business rule");
  }

  // Instructions action
  async function handleSaveInstructions() {
    if (!config) return;
    await persistConfig(
      { customInstructions: instructionsText },
      "Custom AI instructions",
    );
  }

  // Credential actions
  function handleOpenAddCredential() {
    setEditingCred(null);
    setCredForm({
      roleName: config?.roles[0]?.name || "Admin",
      usernameMasked: "",
      secretMasked: "",
    });
    setCredModalOpen(true);
  }

  function handleOpenEditCredential(cred: MaskedCredential) {
    setEditingCred(cred);
    setCredForm({
      roleName: cred.roleName,
      usernameMasked: cred.usernameMasked,
      secretMasked: "",
    });
    setCredModalOpen(true);
  }

  async function handleSaveCredModal(e: React.FormEvent) {
    e.preventDefault();
    if (!config) return;

    if (process.env.NEXT_PUBLIC_USE_MOCKS === "false") {
      const roleName = credForm.roleName.trim() || "user";
      let matchedRole =
        (editingCred ? config.roles.find((r) => r.id === editingCred.roleId) : undefined) ||
        config.roles.find((r) => r.name.toLowerCase() === roleName.toLowerCase());

      try {
        if (!matchedRole) {
          const updatedConfig = await apiClient.updateConfig(config.websiteId, {
            ...config,
            roles: [
              ...config.roles,
              {
                id: `tmp-${Date.now()}`,
                name: roleName,
                description: `${roleName} role`,
                landingPath: "/dashboard",
                allowedModules: ["Dashboard"],
              },
            ],
          });
          matchedRole = updatedConfig.roles.find(
            (r) => r.name.toLowerCase() === roleName.toLowerCase()
          );
        }

        if (!matchedRole) {
          toast.error("Could not resolve role for credential");
          return;
        }

        await (apiClient as any).upsertCredential(
          config.websiteId,
          matchedRole.id,
          credForm.usernameMasked,
          credForm.secretMasked || "unchanged",
        );
        const refreshed = await apiClient.getConfigByWebsiteId(config.websiteId);
        setConfig(refreshed);
        toast.success(`Encrypted & saved credential for ${matchedRole.name}`);
        setCredModalOpen(false);
      } catch (err: any) {
        toast.error(err?.message || "Failed to save credential");
      }
      return;
    }

    let newCreds: MaskedCredential[];
    if (editingCred) {
      newCreds = config.credentials.map((c) =>
        c.roleId === editingCred.roleId
          ? {
              ...c,
              roleName: credForm.roleName,
              usernameMasked: credForm.usernameMasked,
              secretMasked: credForm.secretMasked
                ? "••••••••••••"
                : c.secretMasked,
              lastUpdated: "Just now",
            }
          : c,
      );
    } else {
      const newCred: MaskedCredential = {
        roleId: `role-${Date.now()}`,
        roleName: credForm.roleName,
        usernameMasked: credForm.usernameMasked,
        secretMasked: "••••••••••••",
        hasPassword: true,
        lastUpdated: "Just now",
      };
      newCreds = [...config.credentials, newCred];
    }
    await persistConfig(
      { credentials: newCreds },
      editingCred
        ? `Replaced credential for ${credForm.roleName}`
        : `Added credential for ${credForm.roleName}`,
    );
    setCredModalOpen(false);
  }

  async function handleRemoveCredential(roleId: string, roleName: string) {
    if (!config) return;
    if (process.env.NEXT_PUBLIC_USE_MOCKS === "false") {
      try {
        await (apiClient as any).deleteCredential(config.websiteId, roleId);
        const refreshed = await apiClient.getConfigByWebsiteId(config.websiteId);
        setConfig(refreshed);
        toast.success(`Removed credential for ${roleName}`);
      } catch (err: any) {
        toast.error(err?.message || "Failed to remove credential");
      }
      return;
    }
    const newCreds = config.credentials.filter((c) => c.roleId !== roleId);
    await persistConfig(
      { credentials: newCreds },
      `Removed credential for ${roleName}`,
    );
  }

  async function handleSaveSection(sectionName: string) {
    if (!config) return;
    if (sectionName === "roles") {
      await persistConfig({ roles: config.roles }, "Roles mapping");
    } else if (sectionName === "modules") {
      await persistConfig({ modules: config.modules }, "Modules mapping");
    } else if (sectionName === "auth flow") {
      await handleSaveAuthFlow();
    } else if (sectionName === "business rules") {
      await persistConfig(
        { businessRules: config.businessRules },
        "Business rules mapping",
      );
    } else if (sectionName === "instructions") {
      await handleSaveInstructions();
    } else if (sectionName === "credentials") {
      await persistConfig(
        { credentials: config.credentials },
        "Credentials mapping",
      );
    }
  }

  function handleRestoreVersion(v: ConfigVersion) {
    toast.success(`Restored configuration to v${v.version} ("${v.title}")`);
  }

  if (loading) {
    return (
      <StateView isLoading={true} skeletonCount={5}>
        <div />
      </StateView>
    );
  }

  if (!config) {
    return (
      <div className="py-16 text-center text-[var(--text-muted)]">
        Configuration not found.
      </div>
    );
  }

  const tabsList = [
    { id: "roles", label: "Roles", count: config.roles.length },
    { id: "modules", label: "Modules", count: config.modules.length },
    { id: "auth", label: "Auth flow", count: null },
    {
      id: "rules",
      label: "Business rules",
      count: config.businessRules.length,
    },
    { id: "instructions", label: "Instructions", count: null },
    {
      id: "credentials",
      label: "Credentials",
      count: config.credentials.length,
    },
  ] as const;

  return (
    <div className="space-y-6 animate-enter">
      {/* Top Header matching user screenshot */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-[22px] font-bold text-gray-900 dark:text-white tracking-tight">
            {website?.name || "Website"}
          </h1>
          <p className="mono-data text-[12px] text-gray-500 dark:text-neutral-400 mt-1">
            {website?.baseUrl || ""}
          </p>
        </div>

        <div className="flex items-center gap-2.5 shrink-0 self-start sm:self-auto">
          <Button
            variant="secondary"
            size="md"
            asChild
            className="h-9 px-3.5 text-[13px] font-medium border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--hover-subtle)] hover:border-[var(--border-hover)] text-[var(--text)] rounded-lg transition-colors"
          >
            <Link href="/websites">← Websites</Link>
          </Button>
          <Button
            variant="secondary"
            size="md"
            asChild
            className="h-9 px-3.5 text-[13px] font-medium border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--hover-subtle)] hover:border-[var(--border-hover)] text-[var(--text)] rounded-lg transition-colors"
          >
            <Link
              href={
                website?.name
                  ? `/tasks?website=${encodeURIComponent(website.name)}`
                  : `/tasks?websiteId=${encodeURIComponent(params.id)}`
              }
            >
              View tasks
            </Link>
          </Button>
          <Button
            variant="primary"
            size="md"
            type="button"
            onClick={() =>
              openFormDrawer("create-task", {
                websiteId: website?.id || params.id,
              })
            }
            className="gap-1.5 font-medium bg-[var(--primary)] hover:bg-[var(--primary-hover)] text-[var(--primary-text)] rounded-lg px-4 py-2 text-[13px] shadow-none h-9"
          >
            <Sparkles className="h-4 w-4" /> Create task
          </Button>
        </div>
      </div>

      {/* Read-Only Notice Banner for QA Employee */}
      {!canEditConfig && (
        <div className="bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 rounded-lg p-3.5 text-[12px] flex items-center justify-between">
          <div className="flex items-center gap-2.5 text-amber-900 dark:text-amber-200">
            <Shield className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>
              <strong>Immutable Website Configuration:</strong> QA Employees
              have read-only access. You cannot create, modify, or delete
              website roles, modules, business rules, auth flows, or
              credentials.
            </span>
          </div>
          <span className="text-[11px] font-semibold uppercase tracking-wider bg-amber-100 dark:bg-amber-900/60 text-amber-800 dark:text-amber-300 px-2 py-0.5 rounded shrink-0 ml-3">
            Read-Only
          </span>
        </div>
      )}

      {/* TAB 1: ROLES */}
      {activeTab === "roles" && (
        <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] overflow-hidden shadow-none">
          {/* Card Header */}
          <div className="p-6 pb-5 flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border)]">
            <div>
              <h2 className="text-[15px] font-bold text-gray-900 dark:text-white tracking-tight">
                Website User Roles
              </h2>
              <p className="text-[13px] text-gray-500 dark:text-neutral-400 mt-0.5">
                Application roles tested by the AI agent (separate from platform
                roles).
              </p>
            </div>
            <div className="flex items-center gap-3">
              <TableRowsSelect
                limit={rolesLimit}
                onLimitChange={(nextLimit) => {
                  setRolesLimit(nextLimit);
                  setRolesPage(1);
                }}
              />
              {canEditConfig && (
                <button
                  type="button"
                  onClick={handleOpenAddRole}
                  className="h-8 px-3.5 text-[12px] font-medium bg-[var(--primary)] hover:bg-[var(--primary-hover)] text-[var(--primary-text)] rounded-[6px] transition-colors shadow-none cursor-pointer"
                >
                  + Add role
                </button>
              )}
            </div>
          </div>

          {/* Table */}
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="border-b border-[var(--border)] text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
                  <th className="text-left py-3.5 px-6 font-semibold">ROLE</th>
                  <th className="text-left py-3.5 px-4 font-semibold">
                    DESCRIPTION
                  </th>
                  <th className="text-left py-3.5 px-4 font-semibold">
                    LANDING PATH
                  </th>
                  <th className="text-left py-3.5 px-4 font-semibold">
                    ALLOWED MODULES
                  </th>
                  <th className="text-right py-3.5 px-6 font-semibold">
                    ACTIONS
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {paginateArray(config.roles, rolesPage, rolesLimit).items.map((role) => (
                  <tr
                    key={role.id}
                    className="hover:bg-[var(--hover-row)] transition-colors"
                  >
                    <td className="py-3.5 px-6 font-bold text-[var(--text)]">
                      {role.name}
                    </td>
                    <td className="py-3.5 px-4 text-[var(--text-muted)]">
                      {role.description}
                    </td>
                    <td className="py-3.5 px-4 mono-data text-[var(--text)]">
                      {role.landingPath}
                    </td>
                    <td className="py-3.5 px-4 text-[var(--text-muted)]">
                      {Array.isArray(role.allowedModules)
                        ? role.allowedModules.join(", ")
                        : role.allowedModules}
                    </td>
                    <td className="py-3.5 px-6 text-right">
                      {canEditConfig ? (
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => handleOpenEditRole(role)}
                            className="h-7 px-3 text-[12px] font-medium border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] hover:bg-[var(--hover-subtle)] hover:border-[var(--border-hover)] rounded-[4px] cursor-pointer transition-colors"
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteRole(role.id, role.name)}
                            className="h-7 px-3 text-[12px] font-medium border border-[var(--danger)]/30 bg-[var(--danger-tint)] text-[var(--danger)] hover:bg-[var(--danger)] hover:text-white rounded-[4px] cursor-pointer transition-colors"
                          >
                            Delete
                          </button>
                        </div>
                      ) : (
                        <span className="text-[11px] text-[var(--text-muted)] font-medium italic">
                          Locked
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {(() => {
            const paged = paginateArray(config.roles, rolesPage, rolesLimit);
            return (
              <Pagination
                page={paged.meta.page}
                limit={paged.meta.limit}
                total={paged.meta.total}
                totalPages={paged.meta.totalPages}
                onPageChange={setRolesPage}
              />
            );
          })()}

          {/* Bottom Version Note Bar */}
          {canEditConfig && (
            <div className="p-4 px-6 border-t border-[var(--border)] flex items-center gap-3 bg-[var(--surface)]">
              <input
                type="text"
                placeholder="Version note (e.g. Updated roles mapping)..."
                value={versionNote}
                onChange={(e) => setVersionNote(e.target.value)}
                className="flex-1 h-10 px-3.5 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] transition-colors"
              />
              <button
                type="button"
                onClick={() => handleSaveSection("roles")}
                className="h-10 px-4 rounded-lg bg-[var(--primary)] hover:bg-[var(--primary-hover)] text-[var(--primary-text)] text-[13px] font-medium transition-colors shadow-none shrink-0 cursor-pointer"
              >
                Save roles
              </button>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: MODULES */}
      {activeTab === "modules" && (
        <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] overflow-hidden shadow-none">
          {/* Card Header */}
          <div className="p-6 pb-5 flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border)]">
            <div>
              <h2 className="text-[15px] font-bold text-gray-900 dark:text-white tracking-tight">
                Application Modules & Routes
              </h2>
              <p className="text-[13px] text-gray-500 dark:text-neutral-400 mt-0.5">
                Routes, expected headings, key selectors, and navigation paths.
              </p>
            </div>
            <div className="flex items-center gap-3">
              <TableRowsSelect
                limit={modulesLimit}
                onLimitChange={(nextLimit) => {
                  setModulesLimit(nextLimit);
                  setModulesPage(1);
                }}
              />
              {canEditConfig && (
                <button
                  type="button"
                  onClick={handleOpenAddModule}
                  className="h-8 px-3.5 text-[12px] font-medium bg-[var(--primary)] hover:bg-[var(--primary-hover)] text-[var(--primary-text)] rounded-[6px] transition-colors shadow-none cursor-pointer"
                >
                  + Add module
                </button>
              )}
            </div>
          </div>

          {/* Table */}
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="border-b border-[var(--border)] text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
                  <th className="text-left py-3.5 px-6 font-semibold">
                    MODULE
                  </th>
                  <th className="text-left py-3.5 px-4 font-semibold">ROUTE</th>
                  <th className="text-left py-3.5 px-4 font-semibold">
                    EXPECTED HEADING
                  </th>
                  <th className="text-left py-3.5 px-4 font-semibold">
                    NAVIGATION PATH
                  </th>
                  <th className="text-right py-3.5 px-6 font-semibold">
                    ACTIONS
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {paginateArray(config.modules, modulesPage, modulesLimit).items.map((mod) => (
                  <tr
                    key={mod.id}
                    className="hover:bg-[var(--hover-row)] transition-colors"
                  >
                    <td className="py-3.5 px-6 font-bold text-[var(--text)]">
                      {mod.name}
                    </td>
                    <td className="py-3.5 px-4 mono-data text-[var(--text)]">
                      {mod.path}
                    </td>
                    <td className="py-3.5 px-4 mono-data text-[var(--text-muted)]">
                      {mod.expectedHeading || "—"}
                    </td>
                    <td className="py-3.5 px-4 text-[var(--text-muted)]">
                      {mod.navigationPath ||
                        (mod.navPath ? mod.navPath.join(" → ") : "Direct URL")}
                    </td>
                    <td className="py-3.5 px-6 text-right">
                      {canEditConfig ? (
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => handleOpenEditModule(mod)}
                            className="h-7 px-3 text-[12px] font-medium border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] hover:bg-[var(--hover-subtle)] hover:border-[var(--border-hover)] rounded-[4px] cursor-pointer transition-colors"
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteModule(mod.id, mod.name)}
                            className="h-7 px-3 text-[12px] font-medium border border-[var(--danger)]/30 bg-[var(--danger-tint)] text-[var(--danger)] hover:bg-[var(--danger)] hover:text-white rounded-[4px] cursor-pointer transition-colors"
                          >
                            Delete
                          </button>
                        </div>
                      ) : (
                        <span className="text-[11px] text-[var(--text-muted)] font-medium italic">
                          Locked
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {(() => {
            const paged = paginateArray(config.modules, modulesPage, modulesLimit);
            return (
              <Pagination
                page={paged.meta.page}
                limit={paged.meta.limit}
                total={paged.meta.total}
                totalPages={paged.meta.totalPages}
                onPageChange={setModulesPage}
              />
            );
          })()}

          {/* Bottom Version Note Bar */}
          {canEditConfig && (
            <div className="p-4 px-6 border-t border-[var(--border)] flex items-center gap-3 bg-[var(--surface)]">
              <input
                type="text"
                placeholder="Version note (e.g. Updated modules mapping)..."
                value={versionNote}
                onChange={(e) => setVersionNote(e.target.value)}
                className="flex-1 h-10 px-3.5 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] transition-colors"
              />
              <button
                type="button"
                onClick={() => handleSaveSection("modules")}
                className="h-10 px-4 rounded-lg bg-[var(--primary)] hover:bg-[var(--primary-hover)] text-[var(--primary-text)] text-[13px] font-medium transition-colors shadow-none shrink-0 cursor-pointer"
              >
                Save modules
              </button>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: AUTH FLOW */}
      {activeTab === "auth" && (
        <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] overflow-hidden shadow-none">
          {/* Card Header */}
          <div className="p-6 pb-5 border-b border-[var(--border)]">
            <h2 className="text-[15px] font-bold text-gray-900 dark:text-white tracking-tight">
              Authentication Flow
            </h2>
            <p className="text-[13px] text-gray-500 dark:text-neutral-400 mt-0.5">
              Defines how the runner signs in and verifies session
              establishment.
            </p>
          </div>

          {/* Form Fields */}
          <div className="p-6 space-y-5">
            {/* Row 1 */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              <div className="space-y-1.5">
                <label className="block text-[13px] font-medium text-[var(--text)]">
                  Auth method
                </label>
                <div className="relative">
                  <select
                    disabled={!canEditConfig}
                    value={authForm.authMethod}
                    onChange={(e) =>
                      setAuthForm((p) => ({ ...p, authMethod: e.target.value }))
                    }
                    className="w-full h-10 px-3.5 pr-8 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-gray-900 dark:text-white focus:outline-none focus:border-[var(--primary)] appearance-none cursor-pointer transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                  >
                    <option value="Form login (Email / Password)">
                      Form login (Email / Password)
                    </option>
                    <option value="SSO OAuth 2.0 / OIDC">
                      SSO OAuth 2.0 / OIDC
                    </option>
                    <option value="Bearer API Token">Bearer API Token</option>
                  </select>
                  <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400 pointer-events-none" />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="block text-[13px] font-medium text-[var(--text)]">
                  Post-login redirect target
                </label>
                <input
                  disabled={!canEditConfig}
                  type="text"
                  value={authForm.redirectTarget}
                  onChange={(e) =>
                    setAuthForm((p) => ({
                      ...p,
                      redirectTarget: e.target.value,
                    }))
                  }
                  className="w-full h-10 px-3.5 text-[13px] font-mono rounded-lg border border-[var(--border)] bg-[var(--surface)] text-gray-900 dark:text-white focus:outline-none focus:border-[var(--primary)] transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                />
              </div>
            </div>

            {/* Row 2 */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              <div className="space-y-1.5">
                <label className="block text-[13px] font-medium text-[var(--text)]">
                  Username field name / selector
                </label>
                <input
                  disabled={!canEditConfig}
                  type="text"
                  value={authForm.usernameSelector}
                  onChange={(e) =>
                    setAuthForm((p) => ({
                      ...p,
                      usernameSelector: e.target.value,
                    }))
                  }
                  className="w-full h-10 px-3.5 text-[13px] font-mono rounded-lg border border-[var(--border)] bg-[var(--surface)] text-gray-900 dark:text-white focus:outline-none focus:border-[var(--primary)] transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-[13px] font-medium text-[var(--text)]">
                  Password field name / selector
                </label>
                <input
                  disabled={!canEditConfig}
                  type="text"
                  value={authForm.passwordSelector}
                  onChange={(e) =>
                    setAuthForm((p) => ({
                      ...p,
                      passwordSelector: e.target.value,
                    }))
                  }
                  className="w-full h-10 px-3.5 text-[13px] font-mono rounded-lg border border-[var(--border)] bg-[var(--surface)] text-gray-900 dark:text-white focus:outline-none focus:border-[var(--primary)] transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                />
              </div>
            </div>

            {/* Row 3 */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              <div className="space-y-1.5">
                <label className="block text-[13px] font-medium text-[var(--text)]">
                  Success indicator
                </label>
                <input
                  disabled={!canEditConfig}
                  type="text"
                  value={authForm.successIndicatorSelector}
                  onChange={(e) =>
                    setAuthForm((p) => ({
                      ...p,
                      successIndicatorSelector: e.target.value,
                    }))
                  }
                  className="w-full h-10 px-3.5 text-[13px] font-mono rounded-lg border border-[var(--border)] bg-[var(--surface)] text-gray-900 dark:text-white focus:outline-none focus:border-[var(--primary)] transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-[13px] font-medium text-[var(--text)]">
                  Expected failure message
                </label>
                <input
                  disabled={!canEditConfig}
                  type="text"
                  value={authForm.failureMessageSelector}
                  onChange={(e) =>
                    setAuthForm((p) => ({
                      ...p,
                      failureMessageSelector: e.target.value,
                    }))
                  }
                  className="w-full h-10 px-3.5 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-gray-900 dark:text-white focus:outline-none focus:border-[var(--primary)] transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                />
              </div>
            </div>
          </div>

          {/* Bottom Version Note Bar */}
          {canEditConfig && (
            <div className="p-4 px-6 border-t border-[var(--border)] flex items-center gap-3 bg-[var(--surface)]">
              <input
                type="text"
                placeholder="Version note (e.g. Updated auth flow mapping)..."
                value={versionNote}
                onChange={(e) => setVersionNote(e.target.value)}
                className="flex-1 h-10 px-3.5 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] transition-colors"
              />
              <button
                type="button"
                onClick={handleSaveAuthFlow}
                className="h-10 px-4 rounded-lg bg-[var(--primary)] hover:bg-[var(--primary-hover)] text-[var(--primary-text)] text-[13px] font-medium transition-colors shadow-none shrink-0 cursor-pointer"
              >
                Save auth flow
              </button>
            </div>
          )}
        </div>
      )}

      {/* TAB 4: BUSINESS RULES */}
      {activeTab === "rules" && (
        <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] overflow-hidden shadow-none">
          {/* Card Header */}
          <div className="p-6 pb-5 flex items-start justify-between border-b border-[var(--border)]">
            <div>
              <h2 className="text-[15px] font-bold text-gray-900 dark:text-white tracking-tight">
                Business Rules
              </h2>
              <p className="text-[13px] text-gray-500 dark:text-neutral-400 mt-0.5">
                Domain invariants verified during autonomous goal analysis and execution
                assertions.
              </p>
            </div>
            {canEditConfig && (
              <button
                type="button"
                onClick={handleOpenAddRule}
                className="h-8 px-3.5 text-[12px] font-medium bg-[var(--primary)] hover:bg-[var(--primary-hover)] text-[var(--primary-text)] rounded-[6px] transition-colors shadow-none cursor-pointer"
              >
                + Add rule
              </button>
            )}
          </div>

          {/* Rules List Container */}
          <div className="p-6 space-y-3">
            {config.businessRules.map((rule) => (
              <div
                key={rule.id}
                className={cn(
                  "p-3.5 rounded-lg border flex items-center justify-between gap-4 transition-colors",
                  rule.isActive
                    ? "border-[var(--border)] bg-[var(--surface)]"
                    : "border-[var(--border)] bg-[var(--hover-subtle)] opacity-70",
                )}
              >
                <div className="flex items-center gap-3 min-w-0">
                  {/* Priority Badge */}
                  {rule.priority === "P1" || rule.priority === "high" ? (
                    <span className="mono-data text-[11px] font-bold px-2 py-0.5 rounded-[4px] bg-[#FEE2E2] text-[#DC2626] dark:bg-rose-950/40 dark:text-rose-400 shrink-0">
                      P1
                    </span>
                  ) : rule.priority === "P3" || rule.priority === "low" ? (
                    <span className="mono-data text-[11px] font-bold px-2 py-0.5 rounded-[4px] bg-[var(--primary-tint)] text-[var(--primary)] shrink-0">
                      P3
                    </span>
                  ) : (
                    <span className="mono-data text-[11px] font-bold px-2 py-0.5 rounded-[4px] bg-[#FEF3C7] text-[#D97706] dark:bg-amber-950/40 dark:text-amber-400 shrink-0">
                      P2
                    </span>
                  )}

                  {/* Rule Text */}
                  <span
                    className={cn(
                      "text-[13px] text-gray-900 dark:text-white truncate",
                      !rule.isActive &&
                        "line-through text-gray-400 dark:text-neutral-500",
                    )}
                  >
                    {rule.text}
                  </span>

                  {/* Tag Pill */}
                  {rule.tag && (
                    <span className="text-[11px] text-[var(--text-muted)] bg-[var(--hover-subtle)] border border-[var(--border)] px-2 py-0.5 rounded-full shrink-0">
                      {rule.tag}
                    </span>
                  )}
                </div>

                {/* Right controls: Switch + Edit + Delete */}
                {canEditConfig ? (
                  <div className="flex items-center gap-2.5 shrink-0">
                    <Switch
                      checked={rule.isActive}
                      onCheckedChange={() => toggleRule(rule.id)}
                      className="data-[state=checked]:bg-[var(--primary)]"
                    />
                    <button
                      type="button"
                      onClick={() => handleOpenEditRule(rule)}
                      className="text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 p-1 cursor-pointer transition-colors"
                      title="Edit rule"
                    >
                      <Edit className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteRule(rule.id)}
                      className="text-gray-400 hover:text-rose-600 p-1 cursor-pointer transition-colors"
                      title="Delete rule"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                ) : (
                  <span className="text-[11px] text-gray-400 dark:text-neutral-500 font-medium italic">
                    Locked
                  </span>
                )}
              </div>
            ))}
          </div>

          {/* Bottom Version Note Bar */}
          {canEditConfig && (
            <div className="p-4 px-6 border-t border-[var(--border)] flex items-center gap-3 bg-[var(--surface)]">
              <input
                type="text"
                placeholder="Version note (e.g. Updated business rules mapping)..."
                value={versionNote}
                onChange={(e) => setVersionNote(e.target.value)}
                className="flex-1 h-10 px-3.5 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] transition-colors"
              />
              <button
                type="button"
                onClick={() => handleSaveSection("business rules")}
                className="h-10 px-4 rounded-lg bg-[var(--primary)] hover:bg-[var(--primary-hover)] text-[var(--primary-text)] text-[13px] font-medium transition-colors shadow-none shrink-0 cursor-pointer"
              >
                Save business rules
              </button>
            </div>
          )}
        </div>
      )}

      {/* TAB 5: INSTRUCTIONS */}
      {activeTab === "instructions" && (
        <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] overflow-hidden shadow-none">
          {/* Card Header */}
          <div className="p-6 pb-5 border-b border-[var(--border)]">
            <h2 className="text-[15px] font-bold text-gray-900 dark:text-white tracking-tight">
              Custom AI Instructions
            </h2>
            <p className="text-[13px] text-gray-500 dark:text-neutral-400 mt-0.5">
              Appended directly to the system prompt for Ollama and Gemini.
            </p>
          </div>

          {/* Content */}
          <div className="p-6 space-y-4">
            <div className="flex items-center justify-between">
              <label className="block text-[13px] font-medium text-[var(--text)]">
                System instructions
              </label>
              <span className="mono-data text-[12px] text-gray-400">
                {instructionsText.length} / 2000
              </span>
            </div>

            <textarea
              disabled={!canEditConfig}
              rows={5}
              value={instructionsText}
              onChange={(e) => setInstructionsText(e.target.value)}
              placeholder="Enter instructions appended directly to all AI agent reasoning loops..."
              className="w-full p-3.5 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] transition-colors resize-none leading-relaxed disabled:opacity-60 disabled:cursor-not-allowed"
            />

            {/* Quick Insert Examples */}
            {canEditConfig && (
              <div className="flex flex-wrap items-center gap-2 pt-1 text-[12px]">
                <span className="text-gray-500 dark:text-neutral-400">
                  Insert example:
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setInstructionsText(
                      (prev) => prev + " Ignore cookie consent banners.",
                    )
                  }
                  className="px-2.5 py-1 rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] hover:bg-[var(--hover-subtle)] hover:border-[var(--border-hover)] cursor-pointer transition-colors"
                >
                  + Ignore cookie banners
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setInstructionsText(
                      (prev) =>
                        prev +
                        " Wait for Tracking table hydration before asserting.",
                    )
                  }
                  className="px-2.5 py-1 rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] hover:bg-[var(--hover-subtle)] hover:border-[var(--border-hover)] cursor-pointer transition-colors"
                >
                  + Wait for async hydration
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setInstructionsText(
                      (prev) => prev + " Read-only assertions only.",
                    )
                  }
                  className="px-2.5 py-1 rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] hover:bg-[var(--hover-subtle)] hover:border-[var(--border-hover)] cursor-pointer transition-colors"
                >
                  + Read-only assertions
                </button>
              </div>
            )}
          </div>

          {/* Bottom Version Note Bar */}
          {canEditConfig && (
            <div className="p-4 px-6 border-t border-[var(--border)] flex items-center gap-3 bg-[var(--surface)]">
              <input
                type="text"
                placeholder="Version note (e.g. Updated instructions mapping)..."
                value={versionNote}
                onChange={(e) => setVersionNote(e.target.value)}
                className="flex-1 h-10 px-3.5 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] transition-colors"
              />
              <button
                type="button"
                onClick={handleSaveInstructions}
                className="h-10 px-4 rounded-lg bg-[var(--primary)] hover:bg-[var(--primary-hover)] text-[var(--primary-text)] text-[13px] font-medium transition-colors shadow-none shrink-0 cursor-pointer"
              >
                Save instructions
              </button>
            </div>
          )}
        </div>
      )}

      {/* TAB 6: CREDENTIALS */}
      {activeTab === "credentials" && (
        <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] overflow-hidden shadow-none">
          {/* Card Header */}
          <div className="p-6 pb-5 flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border)]">
            <div>
              <h2 className="text-[15px] font-bold text-gray-900 dark:text-white tracking-tight">
                Role Credentials
              </h2>
              <p className="text-[13px] text-gray-500 dark:text-neutral-400 mt-0.5">
                Encrypted per website role; decrypted only inside execution
                workers.
              </p>
            </div>
            <div className="flex items-center gap-3">
              <TableRowsSelect
                limit={credsLimit}
                onLimitChange={(nextLimit) => {
                  setCredsLimit(nextLimit);
                  setCredsPage(1);
                }}
              />
              {canEditConfig && (
                <button
                  type="button"
                  onClick={handleOpenAddCredential}
                  className="h-8 px-3.5 text-[12px] font-medium bg-[var(--primary)] hover:bg-[var(--primary-hover)] text-[var(--primary-text)] rounded-[6px] transition-colors shadow-none cursor-pointer"
                >
                  + Add credential
                </button>
              )}
            </div>
          </div>

          {/* Table */}
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="border-b border-[var(--border)] text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
                  <th className="text-left py-3.5 px-6 font-semibold">ROLE</th>
                  <th className="text-left py-3.5 px-4 font-semibold">
                    USERNAME / EMAIL
                  </th>
                  <th className="text-left py-3.5 px-4 font-semibold">
                    SECRET
                  </th>
                  <th className="text-left py-3.5 px-4 font-semibold">
                    ROTATED
                  </th>
                  <th className="text-right py-3.5 px-6 font-semibold">
                    ACTIONS
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {paginateArray(config.credentials, credsPage, credsLimit).items.map((cred) => (
                  <tr
                    key={cred.roleId}
                    className="hover:bg-[var(--hover-row)] transition-colors"
                  >
                    <td className="py-3.5 px-6 font-bold text-[var(--text)]">
                      {cred.roleName}
                    </td>
                    <td className="py-3.5 px-4 mono-data text-[var(--text)]">
                      {cred.usernameMasked}
                    </td>
                    <td className="py-3.5 px-4 mono-data text-[var(--text-muted)]">
                      {cred.secretMasked || "••••••••••••"}
                    </td>
                    <td className="py-3.5 px-4 text-[var(--text-muted)]">
                      {cred.lastUpdated}
                    </td>
                    <td className="py-3.5 px-6 text-right">
                      {canEditConfig ? (
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => handleOpenEditCredential(cred)}
                            className="h-7 px-3 text-[12px] font-medium border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] hover:bg-[var(--hover-subtle)] hover:border-[var(--border-hover)] rounded-[4px] cursor-pointer transition-colors"
                          >
                            Replace
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              handleRemoveCredential(cred.roleId, cred.roleName)
                            }
                            className="h-7 px-3 text-[12px] font-medium border border-[var(--danger)]/30 bg-[var(--danger-tint)] text-[var(--danger)] hover:bg-[var(--danger)] hover:text-white rounded-[4px] cursor-pointer transition-colors"
                          >
                            Remove
                          </button>
                        </div>
                      ) : (
                        <span className="text-[11px] text-[var(--text-muted)] font-medium italic">
                          Locked
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {(() => {
            const paged = paginateArray(config.credentials, credsPage, credsLimit);
            return (
              <Pagination
                page={paged.meta.page}
                limit={paged.meta.limit}
                total={paged.meta.total}
                totalPages={paged.meta.totalPages}
                onPageChange={setCredsPage}
              />
            );
          })()}
        </div>
      )}

      {/* Role Add/Edit Side Drawer */}
      <ConfigSideDrawer
        open={roleModalOpen}
        onClose={() => setRoleModalOpen(false)}
        onSubmit={handleSaveRoleModal}
        title={editingRole ? "Edit Role" : "Add Website User Role"}
        description="Define application persona, landing URL, and allowed test modules."
        submitLabel={editingRole ? "Update Role" : "Add Role"}
      >
        <div className="space-y-1.5">
          <label className="block text-[13px] font-medium text-[var(--text)]">
            Role name *
          </label>
          <input
            type="text"
            required
            value={roleForm.name}
            onChange={(e) =>
              setRoleForm((p) => ({ ...p, name: e.target.value }))
            }
            placeholder="e.g. Dispatcher, Billing Specialist, Auditor"
            className="w-full h-11 px-3.5 text-[14px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--ai-ring)] transition-all"
            autoFocus
          />
        </div>

        <div className="space-y-1.5">
          <label className="block text-[13px] font-medium text-[var(--text)]">
            Description
          </label>
          <input
            type="text"
            value={roleForm.description}
            onChange={(e) =>
              setRoleForm((p) => ({ ...p, description: e.target.value }))
            }
            placeholder="e.g. Operates dispatch orders and fleet assign"
            className="w-full h-11 px-3.5 text-[14px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--ai-ring)] transition-all"
          />
        </div>

        <div className="space-y-1.5">
          <label className="block text-[13px] font-medium text-[var(--text)]">
            Landing path
          </label>
          <input
            type="text"
            value={roleForm.landingPath}
            onChange={(e) =>
              setRoleForm((p) => ({ ...p, landingPath: e.target.value }))
            }
            placeholder="e.g. /dashboard or /orders"
            className="w-full h-11 px-3.5 text-[14px] font-mono rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--ai-ring)] transition-all"
          />
        </div>

        <div className="space-y-1.5">
          <label className="block text-[13px] font-medium text-[var(--text)]">
            Allowed modules (comma-separated)
          </label>
          <input
            type="text"
            value={roleForm.allowedModules}
            onChange={(e) =>
              setRoleForm((p) => ({ ...p, allowedModules: e.target.value }))
            }
            placeholder="e.g. Dashboard, Orders, Tracking"
            className="w-full h-11 px-3.5 text-[14px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--ai-ring)] transition-all"
          />
        </div>
      </ConfigSideDrawer>

      {/* Module Add/Edit Side Drawer */}
      <ConfigSideDrawer
        open={moduleModalOpen}
        onClose={() => setModuleModalOpen(false)}
        onSubmit={handleSaveModuleModal}
        title={editingModule ? "Edit Module" : "Add Application Module"}
        description="Target route, expected page heading, and navigation path for AI exploration."
        submitLabel={editingModule ? "Update Module" : "Add Module"}
      >
        <div className="space-y-1.5">
          <label className="block text-[13px] font-medium text-[var(--text)]">
            Module name *
          </label>
          <input
            type="text"
            required
            value={moduleForm.name}
            onChange={(e) =>
              setModuleForm((p) => ({ ...p, name: e.target.value }))
            }
            placeholder="e.g. Tracking, Orders, Invoices"
            className="w-full h-11 px-3.5 text-[14px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--ai-ring)] transition-all"
            autoFocus
          />
        </div>

        <div className="space-y-1.5">
          <label className="block text-[13px] font-medium text-[var(--text)]">
            Target route path *
          </label>
          <input
            type="text"
            required
            value={moduleForm.path}
            onChange={(e) =>
              setModuleForm((p) => ({ ...p, path: e.target.value }))
            }
            placeholder="e.g. /tracking or /invoices"
            className="w-full h-11 px-3.5 text-[14px] font-mono rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--ai-ring)] transition-all"
          />
        </div>

        <div className="space-y-1.5">
          <label className="block text-[13px] font-medium text-[var(--text)]">
            Expected heading
          </label>
          <input
            type="text"
            value={moduleForm.expectedHeading}
            onChange={(e) =>
              setModuleForm((p) => ({ ...p, expectedHeading: e.target.value }))
            }
            placeholder="e.g. Live Shipment Tracking"
            className="w-full h-11 px-3.5 text-[14px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--ai-ring)] transition-all"
          />
        </div>

        <div className="space-y-1.5">
          <label className="block text-[13px] font-medium text-[var(--text)]">
            Navigation path
          </label>
          <input
            type="text"
            value={moduleForm.navigationPath}
            onChange={(e) =>
              setModuleForm((p) => ({ ...p, navigationPath: e.target.value }))
            }
            placeholder="e.g. Sidebar → Logistics → Tracking"
            className="w-full h-11 px-3.5 text-[14px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--ai-ring)] transition-all"
          />
        </div>
      </ConfigSideDrawer>

      {/* Rule Add/Edit Side Drawer */}
      <ConfigSideDrawer
        open={ruleModalOpen}
        onClose={() => setRuleModalOpen(false)}
        onSubmit={handleSaveRuleModal}
        title={editingRule ? "Edit Business Rule" : "Add Business Rule"}
        description="Invariants verified during autonomous goal analysis and AI execution assertions."
        submitLabel={editingRule ? "Update Rule" : "Add Rule"}
      >
        <div className="space-y-1.5">
          <label className="block text-[13px] font-medium text-[var(--text)]">
            Rule description *
          </label>
          <textarea
            required
            rows={4}
            value={ruleForm.text}
            onChange={(e) =>
              setRuleForm((p) => ({ ...p, text: e.target.value }))
            }
            placeholder="e.g. Dispatcher role cannot access /billing/invoices without OTP"
            className="w-full p-3.5 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--ai-ring)] resize-none leading-relaxed transition-all"
            autoFocus
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label className="block text-[13px] font-medium text-[var(--text)]">
              Priority
            </label>
            <select
              value={ruleForm.priority}
              onChange={(e) =>
                setRuleForm((p) => ({
                  ...p,
                  priority: e.target.value as "P1" | "P2" | "P3",
                }))
              }
              className="w-full h-11 px-3.5 text-[14px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--ai-ring)] transition-all cursor-pointer"
            >
              <option value="P1">P1 (Critical Assertion)</option>
              <option value="P2">P2 (Standard Invariant)</option>
              <option value="P3">P3 (Minor / Informational)</option>
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="block text-[13px] font-medium text-[var(--text)]">
              Active status
            </label>
            <div className="h-11 px-3.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] flex items-center justify-between">
              <span className="text-[13px] text-[var(--text-muted)]">
                {ruleForm.isActive ? "Active in AI prompts" : "Disabled"}
              </span>
              <Switch
                checked={ruleForm.isActive}
                onCheckedChange={(checked) =>
                  setRuleForm((p) => ({ ...p, isActive: checked }))
                }
              />
            </div>
          </div>
        </div>
      </ConfigSideDrawer>

      {/* Credential Add/Edit Side Drawer */}
      <ConfigSideDrawer
        open={credModalOpen}
        onClose={() => setCredModalOpen(false)}
        onSubmit={handleSaveCredModal}
        title={editingCred ? "Replace Credential" : "Add Role Credential"}
        description="Credentials are encrypted and masked; decrypted only in worker execution sandboxes."
        submitLabel={editingCred ? "Save Credential" : "Add Credential"}
      >
        <div className="space-y-1.5">
          <label className="block text-[13px] font-medium text-[var(--text)]">
            Role *
          </label>
          <input
            type="text"
            required
            value={credForm.roleName}
            onChange={(e) =>
              setCredForm((p) => ({ ...p, roleName: e.target.value }))
            }
            placeholder="e.g. employee or admin"
            className="w-full h-11 px-3.5 text-[14px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--ai-ring)] transition-all"
          />
        </div>

        <div className="space-y-1.5">
          <label className="block text-[13px] font-medium text-[var(--text)]">
            Username / Email *
          </label>
          <input
            type="text"
            required
            value={credForm.usernameMasked}
            onChange={(e) =>
              setCredForm((p) => ({ ...p, usernameMasked: e.target.value }))
            }
            placeholder="e.g. dispatcher@acme.internal"
            className="w-full h-11 px-3.5 text-[14px] font-mono rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--ai-ring)] transition-all"
            autoFocus
          />
        </div>

        <div className="space-y-1.5">
          <label className="block text-[13px] font-medium text-[var(--text)]">
            Password{" "}
            {editingCred ? "(Leave blank to keep existing)" : "*"}
          </label>
          <input
            type="password"
            required={!editingCred}
            value={credForm.secretMasked}
            onChange={(e) =>
              setCredForm((p) => ({ ...p, secretMasked: e.target.value }))
            }
            placeholder="••••••••••••"
            className="w-full h-11 px-3.5 text-[14px] font-mono rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--ai-ring)] transition-all"
          />
        </div>
      </ConfigSideDrawer>
    </div>
  );
}

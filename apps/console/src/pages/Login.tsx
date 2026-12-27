import { useState, useEffect, useRef } from "react";
import { motion } from "motion/react";
import { useNavigate } from "react-router";
import { authClient } from "../lib/auth-client";
import { useAuth } from "../lib/auth";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ModernLoginShell } from "@/components/ui/modern-login-signup";
import { Field } from "../components/Field";
import { GitHubIcon } from "../components/icons";
import { Turnstile } from "../components/Turnstile";
import { Logo } from "../components/Logo";
import { setActiveTenantId } from "../lib/api";
import { useApiQuery } from "../lib/useApiQuery";
import { useI18n } from "../i18n";
import { useBranding } from "../lib/branding";

// Clear browser-cached tenant pin on every successful auth transition.
// The pin is per-user — different login → different membership set →
// the previous user's tenant id is at best meaningless and at worst
// triggers "Not a member" 403s on every subsequent request.
// TenantSwitcher repopulates from /v1/oma/me/tenants on next page load.
function onLoginSuccess(redirect: () => void) {
  setActiveTenantId(null);
  redirect();
}

type Mode =
  | "chooser"
  | "login"
  | "signup"
  | "otp-login"
  | "verify-signup"
  | "verify-login"
  | "forgot"
  | "reset-otp";

function GoogleIcon() {
  return (
    <svg aria-hidden="true" className="size-4" viewBox="0 0 24 24">
      <path
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 01-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z"
        fill="#4285F4"
      />
      <path
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
        fill="#34A853"
      />
      <path
        d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
        fill="#FBBC05"
      />
      <path
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
        fill="#EA4335"
      />
    </svg>
  );
}

export function Login() {
  const { isAuthenticated, isLoading } = useAuth();
  const branding = useBranding();
  const nav = useNavigate();
  const [mode, setMode] = useState<Mode>("chooser");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [otp, setOtp] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const { t } = useI18n();
  // /auth-info is a public unauthenticated endpoint advertising which
  // providers (google / github / email-otp) are wired up and the Turnstile public
  // site key. TQ keeps the result cached + deduped across this page's
  // re-mounts so a navigation between modes doesn't refetch.
  const { data: authInfo } = useApiQuery<{
    providers?: string[];
    oidc?: { id: string; name: string }[];
    email_password?: boolean;
    require_email_verification?: boolean;
    password_reset?: boolean;
    sign_up?: boolean;
    turnstile_site_key?: string | null;
  }>("/auth-info");
  const googleEnabled = !!authInfo?.providers?.includes("google");
  const githubEnabled = !!authInfo?.providers?.includes("github");
  // Deployment-configured OpenID Connect providers, for example a company SSO.
  const oidcProviders = authInfo?.oidc ?? [];
  // A deployment may turn email and password off and leave only SSO. Older
  // backends omit the field; treat that as on.
  const emailEnabled = authInfo?.email_password !== false;
  // OTP availability is distinct from the sign-up verification gate. Older
  // backends used the provider list for both; retain that fallback only when
  // the explicit capability fields are absent.
  const emailOtpEnabled = !!authInfo?.providers?.includes("email-otp");
  const emailVerifyRequired = authInfo?.require_email_verification ?? emailOtpEnabled;
  const passwordResetEnabled = authInfo?.password_reset ?? emailOtpEnabled;
  // A deployment may close sign-up. Older backends omit the field; treat that as open.
  const signUpEnabled = authInfo?.sign_up !== false;
  // Turnstile site key (public) is read from /auth-info; null when the
  // backend hasn't been configured yet, in which case the auth middleware
  // also soft-passes — both sides agree to skip the check.
  const turnstileSiteKey = authInfo?.turnstile_site_key ?? null;
  const [turnstileToken, setTurnstileToken] = useState("");
  // Reset through the official API after a token is consumed; keep the widget mounted.
  const [turnstileNonce, setTurnstileNonce] = useState(0);
  const otpRef = useRef<HTMLInputElement>(null);

  // Honor `?next=` so callers (e.g. /cli/login) can bounce through here and
  // land back where they started after sign-in. Restricted to same-origin
  // paths so a malicious link can't trick the user into redirecting offsite.
  const nextUrl = (() => {
    const raw = new URLSearchParams(window.location.search).get("next");
    if (!raw) return "/";
    if (raw.startsWith("/") && !raw.startsWith("//")) return raw;
    return "/";
  })();

  // Auto-redirect when an already-authenticated user lands on /login (e.g.
  // a stale tab, a successful auth handler whose explicit nav silently
  // dropped, or someone hitting /login?next=... with an existing session).
  // Each mode handler below ALSO calls nav(nextUrl) on success; this
  // effect catches anything that fell through.
  //
  // Subtlety: we DON'T call onLoginSuccess() here because that resets
  // active tenant — fine when the user just signed in (membership may
  // have changed) but unwanted when they're just being bounced through
  // /login with an existing session. Tenant reset is the handlers' job;
  // this effect is just a safety net to make sure an authenticated user
  // never gets stranded on the login form.
  //
  // We also wait for !isLoading so we don't fire while Better Auth's
  // useSession is still pending its first result (isAuthenticated reads
  // spuriously false during that window).
  useEffect(() => {
    if (!isLoading && isAuthenticated) {
      nav(nextUrl, { replace: true });
    }
  }, [isAuthenticated, isLoading]);

  useEffect(() => {
    if (
      (mode === "verify-signup" || mode === "verify-login" || mode === "reset-otp") &&
      otpRef.current
    ) {
      otpRef.current.focus();
    }
  }, [mode]);

  const clearOtp = () => setOtp("");

  // OTP submission itself does not send mail. Resend still needs a fresh token.
  const isEmailSendMode =
    mode === "signup" || mode === "login" || mode === "otp-login" || mode === "forgot";

  const tokenRef = useRef("");
  const clearTurnstileToken = () => {
    tokenRef.current = "";
    setTurnstileToken("");
  };
  const handleTurnstileToken = (token: string) => {
    tokenRef.current = token;
    setTurnstileToken(token);
  };
  const resetTurnstile = () => {
    clearTurnstileToken();
    setTurnstileNonce((n) => n + 1);
  };
  const buildTurnstileOpts = () => {
    if (!turnstileSiteKey) return undefined;
    const token = tokenRef.current;
    if (!token) throw new Error("Complete the security verification first.");
    // Each backend request consumes one token. Never reuse it for a second request.
    clearTurnstileToken();
    return { headers: { "cf-turnstile-token": token } };
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);

    try {
      // The official success callback enables sending; never wait on an invented challenge timer.
      const turnstileFetchOpts = isEmailSendMode ? await buildTurnstileOpts() : undefined;

      if (mode === "signup") {
        const { error } = await authClient.signUp.email({
          email,
          password,
          name: name || email.split("@")[0],
          fetchOptions: turnstileFetchOpts,
        });
        if (error) throw new Error(error.message);
        clearOtp();
        if (emailVerifyRequired) {
          // OTP gate enabled — show verify screen, OTP delivered via
          // operator's sendVerificationOTP wiring.
          setMode("verify-signup");
        } else {
          // Default self-host (no SMTP) — better-auth already created a
          // session cookie at sign-up. Either we already see it via
          // useAuth (the redirect effect at the top fires), or the
          // session writes briefly raced; explicit signIn.email is the
          // belt-and-braces path that always lands the cookie.
          await authClient.signIn.email({ email, password });
          onLoginSuccess(() => nav(nextUrl, { replace: true }));
        }
      } else if (mode === "login") {
        const { error } = await authClient.signIn.email({
          email,
          password,
          fetchOptions: turnstileFetchOpts,
        });
        if (error) {
          // better-auth signals "needs to verify email" via code=EMAIL_NOT_VERIFIED
          // (message is "Email not verified" — note `verifIED`, which is why
          // includes("verify")/("verification") both miss it). Match the code
          // first, fall back to broader substring for non-better-auth backends.
          const needsVerify =
            (error as { code?: string }).code === "EMAIL_NOT_VERIFIED" ||
            error.message?.toLowerCase().includes("verif");
          if (needsVerify) {
            // signIn already consumed the token. Let the OTP page's official
            // widget obtain a fresh one before the user requests Resend.
            clearOtp();
            setMode("verify-signup");
            setError("Complete the security verification and choose Resend to request an email code.");
          } else {
            throw new Error(error.message);
          }
        } else {
          onLoginSuccess(() => nav(nextUrl, { replace: true }));
        }
      } else if (mode === "otp-login") {
        const { error } = await authClient.emailOtp.sendVerificationOtp({
          email,
          type: "sign-in",
          fetchOptions: turnstileFetchOpts,
        });
        if (error) throw new Error(error.message);
        clearOtp();
        setMode("verify-login");
      } else if (mode === "verify-signup") {
        const { error } = await authClient.emailOtp.verifyEmail({
          email,
          otp,
        });
        if (error) throw new Error(error.message);
        onLoginSuccess(() => nav(nextUrl, { replace: true }));
      } else if (mode === "verify-login") {
        const signInOtp = authClient.signIn.emailOtp as any;
        const { error } = await signInOtp({ email, otp });
        if (error) throw new Error(error.message);
        // No `if (data)` guard — better-auth's client wrapper sometimes
        // returns a falsy `data` even on a successful sign-in (server
        // sets the session cookie either way). Treating absence-of-error
        // as success matches every other handler in this file and keeps
        // the user from getting stranded on the verify form.
        onLoginSuccess(() => nav(nextUrl, { replace: true }));
      } else if (mode === "forgot") {
        const { error } = await authClient.emailOtp.sendVerificationOtp({
          email,
          type: "forget-password",
          fetchOptions: turnstileFetchOpts,
        });
        if (error) throw new Error(error.message);
        clearOtp();
        setPassword("");
        setMode("reset-otp");
      } else if (mode === "reset-otp") {
        const res = await fetch("/auth/email-otp/reset-password", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, otp, password }),
        });
        const data = await res.json() as any;
        if (!res.ok) throw new Error(data?.message || "Failed to reset password");
        setError("");
        setMode("login");
        toast.success("Password reset successfully. Please sign in.");
      }
    } catch (err: any) {
      // Surface real cause when present. Anthropic-style envelope nests as
      // `{error:{type,message}}`; better-auth surfaces top-level `message`.
      // Some upstream limiters (CF Rate Limiting binding) only set the
      // nested form — read both before falling back to a generic string.
      const msg =
        err?.message ||
        err?.error?.message ||
        err?.body?.error?.message ||
        "Authentication failed";
      setError(msg);
    } finally {
      // Always reset the Turnstile token after a submit attempt — tokens
      // are single-use, so we'd 401 on the next try otherwise.
      if (isEmailSendMode) resetTurnstile();
      setLoading(false);
    }
  };

  const handleResend = async () => {
    setError("");
    setLoading(true);
    try {
      const typeMap: Record<string, "sign-in" | "email-verification" | "forget-password"> = {
        "verify-signup": "email-verification",
        "verify-login": "sign-in",
        "reset-otp": "forget-password",
      };
      const opts = await buildTurnstileOpts();
      const { error } = await authClient.emailOtp.sendVerificationOtp({
        email,
        type: typeMap[mode] || "email-verification",
        fetchOptions: opts,
      });
      if (error) throw new Error(error.message);
      clearOtp();
    } catch (err: any) {
      setError(err.message || "Failed to resend code");
    } finally {
      resetTurnstile();
      setLoading(false);
    }
  };

  const handleSocialSignIn = async (provider: "google" | "github") => {
    await authClient.signIn.social({
      provider,
      callbackURL: nextUrl,
    });
  };

  const handleOidcSignIn = async (providerId: string) => {
    setError("");
    const { error } = await authClient.signIn.oauth2({
      providerId,
      callbackURL: nextUrl,
    });
    if (error) setError(error.message ?? "Sign-in failed");
  };

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-bg">
        <div className="text-fg-subtle text-sm">Loading...</div>
      </div>
    );
  }

  const isOtpMode = mode === "verify-signup" || mode === "verify-login" || mode === "reset-otp";

  const titles: Record<Mode, string> = {
    chooser: branding.loginTitle ?? `Log in to ${branding.productName}`,
    login: "Log in with email",
    signup: "Create your account",
    "otp-login": "Sign in with email code",
    "verify-signup": "Verify your email",
    "verify-login": "Enter your code",
    forgot: "Reset password",
    "reset-otp": "Reset your password",
  };

  const subtitles: Record<Mode, string> = {
    chooser: branding.loginSubtitle ?? "",
    login: "Use your email and password",
    signup: `Get started with ${branding.productName}`,
    "otp-login": "We'll send a 6-digit code to your email",
    "verify-signup": `We sent a code to ${email}`,
    "verify-login": `We sent a code to ${email}`,
    forgot: "We'll send a code to reset your password",
    "reset-otp": `Enter the code sent to ${email}`,
  };

  const compactLinkClass =
    "relative h-auto min-h-0 px-0 py-0 text-[color-mix(in_srgb,var(--brand)_72%,var(--fg))] dark:text-brand after:absolute after:-inset-x-2 after:-inset-y-3 after:content-['']";

  return (
    <ModernLoginShell>
      <div className="flex flex-col gap-8">
        <header className="flex flex-col items-center text-center">
          <Logo size="lg" />
          <div className="mt-5 space-y-1.5">
            <h1 className="text-lg font-medium tracking-[-0.015em] text-fg">
              {titles[mode]}
            </h1>
            {subtitles[mode] && (
              <p className="text-sm text-fg-muted">{subtitles[mode]}</p>
            )}
          </div>
        </header>

        {mode === "chooser" && (
          <div role="group" aria-label="Sign in options" className="flex flex-col gap-3">
            {error && (
              <div
                role="alert"
                aria-live="polite"
                className="rounded-lg border border-danger/20 bg-danger-subtle px-3 py-2.5 text-sm leading-5 text-danger"
              >
                {error}
              </div>
            )}
            {oidcProviders.map((p, i) => (
              <Button
                key={p.id}
                type="button"
                size="lg"
                variant={i === 0 ? "default" : "outline"}
                onClick={() => handleOidcSignIn(p.id)}
                className="h-11 w-full rounded-full"
              >
                Continue with {p.name}
              </Button>
            ))}
            {googleEnabled && (
              <Button
                type="button"
                size="lg"
                variant={oidcProviders.length > 0 ? "outline" : "default"}
                onClick={() => handleSocialSignIn("google")}
                className="h-11 w-full rounded-full"
              >
                <GoogleIcon />
                Continue with Google
              </Button>
            )}
            {githubEnabled && (
              <Button
                type="button"
                variant="outline"
                size="lg"
                onClick={() => handleSocialSignIn("github")}
                className="h-11 w-full rounded-full"
              >
                <GitHubIcon className="size-4" />
                Continue with GitHub
              </Button>
            )}
            {emailEnabled && (
              <Button
                type="button"
                variant={
                  googleEnabled || githubEnabled || oidcProviders.length > 0
                    ? "outline"
                    : "default"
                }
                size="lg"
                onClick={() => {
                  setMode("login");
                  setError("");
                }}
                className="h-11 w-full rounded-full"
              >
                Continue with email
              </Button>
            )}
          </div>
        )}

        {mode !== "chooser" && (
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          {error && (
            <div
              id="auth-error"
              role="alert"
              aria-live="polite"
              className="rounded-lg border border-danger/20 bg-danger-subtle px-3 py-2.5 text-sm leading-5 text-danger"
            >
              {error}
            </div>
          )}

          {mode === "signup" && (
            <Field label="Name">
              <Input
                id="auth-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="h-10"
                placeholder="Your name"
                autoComplete="name"
              />
            </Field>
          )}

          {!isOtpMode && (
            <Field label="Email">
              <Input
                id="auth-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="h-10"
                placeholder="you@example.com"
                required
                autoFocus
                name="email"
                autoComplete={mode === "signup" ? "email" : "username"}
              />
            </Field>
          )}

          {(mode === "login" || mode === "signup") && (
            <div data-login-field="password" className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <Label htmlFor="auth-password" className="text-sm text-fg">
                  Password
                </Label>
                {mode === "login" && passwordResetEnabled && (
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    onClick={() => {
                      setMode("forgot");
                      setError("");
                    }}
                    className={compactLinkClass}
                  >
                    Forgot password?
                  </Button>
                )}
              </div>
              <Input
                id="auth-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="h-10"
                placeholder={t.login.minChars}
                required
                minLength={8}
                name="password"
                autoComplete={mode === "login" ? "current-password" : "new-password"}
              />
            </div>
          )}

          {isOtpMode && (
            <Field label="Verification code">
              <Input
                id="auth-otp"
                ref={otpRef}
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={6}
                value={otp}
                onChange={(e) =>
                  setOtp(e.target.value.replace(/\D/g, "").slice(0, 6))
                }
                className="h-10 text-center font-mono text-lg tracking-[0.5em]"
                placeholder="000000"
                required
                autoComplete="one-time-code"
              />
            </Field>
          )}

          {mode === "reset-otp" && (
            <Field label="New password">
              <Input
                id="auth-new-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="h-10"
                placeholder="Min 8 characters"
                required
                minLength={8}
                name="new-password"
                autoComplete="new-password"
              />
            </Field>
          )}

          <div
            role="group"
            aria-label={mode === "login" ? "Sign in actions" : "Form actions"}
            className="flex select-none flex-col gap-2 pt-1"
          >
            <Button
              type="submit"
              size="lg"
              loading={loading}
              loadingLabel="Loading..."
              disabled={
                (!isOtpMode && !email) ||
                (isOtpMode && otp.length < 6) ||
                ((mode === "login" || mode === "signup") && !password) ||
                (mode === "reset-otp" && !password) ||
                (isEmailSendMode && !!turnstileSiteKey && !turnstileToken)
              }
              className="h-10 w-full disabled:pointer-events-auto"
            >
              {mode === "login"
                ? "Sign in"
                : mode === "signup"
                  ? "Create account"
                  : mode === "otp-login"
                    ? "Send code"
                    : mode === "forgot"
                      ? "Send reset code"
                      : mode === "reset-otp"
                        ? "Reset password"
                        : "Verify"}
            </Button>
            {turnstileSiteKey && (
              <motion.div layout="position" initial={false} role="region" aria-label="Security verification">
                <Turnstile
                  resetKey={turnstileNonce}
                  siteKey={turnstileSiteKey}
                  onToken={handleTurnstileToken}
                  onExpire={clearTurnstileToken}
                  onError={clearTurnstileToken}
                  appearance="always"
                />
              </motion.div>
            )}
            {mode === "login" && emailOtpEnabled && (
              <Button
                type="button"
                variant="outline"
                size="lg"
                onClick={() => {
                  setMode("otp-login");
                  setError("");
                }}
                className="h-10 w-full"
              >
                Sign in with email code
              </Button>
            )}
          </div>
        </form>
        )}

        {mode !== "chooser" && isOtpMode && (
          <div className="text-center text-sm text-fg-muted">
            Didn't receive the code?{" "}
            <Button
              type="button"
              variant="link"
              size="sm"
              onClick={handleResend}
              disabled={loading || (!!turnstileSiteKey && !turnstileToken)}
              className={compactLinkClass}
            >
              Resend
            </Button>
          </div>
        )}

        {mode === "login" && (
          <Button
            type="button"
            variant="link"
            size="sm"
            onClick={() => {
              setMode("chooser");
              setError("");
            }}
            className={`${compactLinkClass} self-center text-fg-muted`}
          >
            Back to sign in options
          </Button>
        )}

        <motion.div
          layout="position"
          initial={false}
          role="group"
          aria-label="Account options"
          className="flex min-h-6 select-none items-center justify-center gap-1 text-center text-sm text-fg-muted"
        >
          {mode === "chooser" && emailEnabled && signUpEnabled && (
            <>
              <span>Don't have an account?</span>
              <Button
                type="button"
                variant="link"
                size="sm"
                onClick={() => {
                  setMode("signup");
                  setError("");
                }}
                className={compactLinkClass}
              >
                Sign up
              </Button>
            </>
          )}
          {mode === "login" && signUpEnabled && (
            <>
              <span>New to {branding.productName}?</span>
              <Button
                type="button"
                variant="link"
                size="sm"
                onClick={() => {
                  setMode("signup");
                  setError("");
                }}
                className={compactLinkClass}
              >
                Sign up
              </Button>
            </>
          )}
          {mode === "signup" && (
            <>
              <span>Already have an account?</span>
              <Button
                type="button"
                variant="link"
                size="sm"
                onClick={() => {
                  setMode("login");
                  setError("");
                }}
                className={compactLinkClass}
              >
                Sign in
              </Button>
            </>
          )}
          {mode === "otp-login" && (
            <>
              <span>Prefer a password?</span>
              <Button
                type="button"
                variant="link"
                size="sm"
                onClick={() => {
                  setMode("login");
                  setError("");
                }}
                className={compactLinkClass}
              >
                Sign in
              </Button>
            </>
          )}
          {(mode === "verify-signup" || mode === "verify-login") && (
            <Button
              type="button"
              variant="link"
              size="sm"
              onClick={() => {
                setMode(mode === "verify-signup" ? "signup" : "otp-login");
                setError("");
                clearOtp();
              }}
              className={compactLinkClass}
            >
              Go back
            </Button>
          )}
          {mode === "forgot" && (
            <>
              <span>Remember your password?</span>
              <Button
                type="button"
                variant="link"
                size="sm"
                onClick={() => {
                  setMode("login");
                  setError("");
                }}
                className={compactLinkClass}
              >
                Sign in
              </Button>
            </>
          )}
          {mode === "reset-otp" && (
            <Button
              type="button"
              variant="link"
              size="sm"
              onClick={() => {
                setMode("forgot");
                setError("");
                clearOtp();
              }}
              className={compactLinkClass}
            >
              Go back
            </Button>
          )}
        </motion.div>
      </div>
    </ModernLoginShell>
  );
}

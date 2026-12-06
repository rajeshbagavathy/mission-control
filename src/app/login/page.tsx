"use client";

import { Radar } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type Step = "loading" | "setup" | "qr" | "password" | "code";

export default function LoginPage() {
  const router = useRouter();
  const [step, setStep] = useState<Step>("loading");
  const [setupCode, setSetupCode] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [qr, setQr] = useState("");
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void (async () => {
      const res = await fetch("/api/auth/status");
      const body = (await res.json()) as { configured?: boolean; authenticated?: boolean };
      if (body.authenticated) {
        router.replace("/");
        return;
      }
      setStep(body.configured ? "password" : "setup");
    })();
  }, [router]);

  async function submit(path: string, payload: object, next: Step | "home") {
    setBusy(true);
    setError("");
    const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    const body = (await res.json().catch(() => ({}))) as { error?: string; qr?: string; secret?: string };
    setBusy(false);
    if (!res.ok) {
      setError(body.error || "Could not sign in.");
      return;
    }
    if (body.qr) {
      setQr(body.qr);
      setSecret(body.secret ?? "");
    }
    if (next === "home") router.replace("/");
    else setStep(next);
  }

  return (
    <div className="mx-auto flex min-h-[70vh] w-full max-w-md items-center">
      <Card className="w-full">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Radar className="size-5 text-primary" />
            Mission Control
          </CardTitle>
          <CardDescription>
            {step === "setup" && "Choose a password you can remember. You will use it with a code from your phone."}
            {step === "qr" && "Add Mission Control in Google Authenticator, Microsoft Authenticator, or Authy, then enter the 6-digit code."}
            {step === "password" && "Enter your password. The next step is the code from your phone."}
            {step === "code" && "Enter the 6-digit code from the authenticator app on your phone."}
            {step === "loading" && "Checking sign-in…"}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {step === "setup" && (
            <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void submit("/api/auth/setup", { setupCode, password }, "qr"); }}>
              <div className="flex flex-col gap-2">
                <Label htmlFor="setup">Setup code</Label>
                <Input id="setup" autoComplete="off" value={setupCode} onChange={(e) => setSetupCode(e.target.value)} />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="password">New password</Label>
                <Input id="password" type="password" autoComplete="new-password" minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} />
              </div>
              <Button type="submit" disabled={busy || password.length < 8 || setupCode.length === 0}>Continue</Button>
            </form>
          )}
          {step === "qr" && (
            <form className="flex flex-col items-center gap-4" onSubmit={(e) => { e.preventDefault(); void submit("/api/auth/totp", { code }, "home"); }}>
              {qr && <img src={qr} alt="QR code for the authenticator app" className="rounded-md bg-white p-2" />}
              <p className="text-center text-xs text-muted-foreground">If the camera cannot scan it, type this key into the app: {secret}</p>
              <Input inputMode="numeric" autoComplete="one-time-code" placeholder="6-digit code" value={code} onChange={(e) => setCode(e.target.value)} />
              <Button className="w-full" type="submit" disabled={busy || code.replace(/\s/g, "").length !== 6}>Finish setup</Button>
            </form>
          )}
          {step === "password" && (
            <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void submit("/api/auth/login", { password }, "code"); }}>
              <div className="flex flex-col gap-2">
                <Label htmlFor="password">Password</Label>
                <Input id="password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
              </div>
              <Button type="submit" disabled={busy || password.length === 0}>Continue</Button>
            </form>
          )}
          {step === "code" && (
            <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void submit("/api/auth/totp", { code }, "home"); }}>
              <Input inputMode="numeric" autoComplete="one-time-code" placeholder="6-digit code" value={code} onChange={(e) => setCode(e.target.value)} />
              <Button type="submit" disabled={busy || code.replace(/\s/g, "").length !== 6}>Sign in</Button>
            </form>
          )}
          {error && <p className="text-sm text-destructive">{error}</p>}
        </CardContent>
      </Card>
    </div>
  );
}

'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { Eye, EyeOff } from 'lucide-react'
import { useAuthStore, MOCK_USERS, type UserRole } from '@/stores/auth.store'
import { apiClient } from '@/lib/apiClient'
import { ROLE_DEFINITIONS } from '@/lib/permissions'
import { toast } from 'sonner'

const FLOW_STEPS = [
  { label: 'Goal', nodeClass: 'login-node-1' },
  { label: 'Explore', nodeClass: 'login-node-2' },
  { label: 'Run', nodeClass: 'login-node-3' },
  { label: 'Report', nodeClass: 'login-node-4' },
]

export default function LoginPage() {
  const router = useRouter()
  const { setAuth } = useAuthStore()

  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPass, setShowPass] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true)
    setError('')

    const trimmedEmail = email.trim()
    const trimmedPassword = password.trim()
    if (!trimmedEmail || !trimmedPassword) {
      setError('Please enter both email and password')
      setLoading(false)
      return
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      setError('Please enter a valid email address')
      setLoading(false)
      return
    }

    if (process.env.NEXT_PUBLIC_USE_MOCKS === 'false') {
      try {
        const res = await (apiClient as any).login(trimmedEmail, trimmedPassword)
        setAuth(res.user, res.accessToken)
        toast.success(`Welcome, ${res.user.name}!`, {
          description: `Signed in as ${ROLE_DEFINITIONS[res.user.role as UserRole]?.label || res.user.role}`,
        })
        router.push('/tasks')
      } catch {
        setError('Email or password is incorrect')
      } finally {
        setLoading(false)
      }
      return
    }

    await new Promise((r) => setTimeout(r, 250))

    const user = MOCK_USERS.admin
    setAuth({ ...user, email: trimmedEmail }, 'mock-token-admin')
    toast.success(`Welcome, ${user.name}!`)
    router.push('/tasks')
  }

  return (
    <div className="login-split">
      {/* Left graphic panel (1.1fr, hidden below 860px) */}
      <div
        className="login-left-panel relative flex-col items-center justify-center px-10 py-12 overflow-hidden border-r border-[#c5d6f0]"
        style={{
          backgroundColor: '#ebf1ff',
          backgroundImage:
            'linear-gradient(to right, rgba(146, 175, 215, 0.35) 1px, transparent 1px), linear-gradient(to bottom, rgba(146, 175, 215, 0.35) 1px, transparent 1px)',
          backgroundSize: '32px 32px',
        }}
      >
        <div className="relative z-10 w-full max-w-[440px] flex flex-col items-center text-center">
          {/* 4-step flow diagram */}
          <div className="relative w-full max-w-[380px] mb-12">
            {/* Connecting track */}
            <div
              aria-hidden="true"
              className="absolute top-[20px] left-[12%] right-[12%] h-[2px]"
              style={{ backgroundColor: '#d1ddee' }}
            >
              <div
                className="login-flow-dot absolute top-1/2 -translate-y-1/2 -translate-x-1/2 h-2.5 w-2.5 rounded-full"
                style={{ backgroundColor: '#415a77' }}
              />
            </div>

            {/* Nodes */}
            <div className="relative grid grid-cols-4 gap-2">
              {FLOW_STEPS.map((step) => (
                <div key={step.label} className="flex flex-col items-center gap-3">
                  <div
                    className={`${step.nodeClass} h-10 w-10 rounded-full border-2 shadow-sm transition-colors`}
                    style={{
                      backgroundColor: '#d1ddee',
                      borderColor: '#92afd7',
                    }}
                  />
                  <span
                    className="text-[14px] font-semibold tracking-tight"
                    style={{ color: '#14213d' }}
                  >
                    {step.label}
                  </span>
                </div>
              ))}
            </div>
          </div>

          <h2
            className="text-[30px] font-bold tracking-tight mb-3"
            style={{ color: '#14213d' }}
          >
            From idea to report
          </h2>
          <p
            className="text-[16px] leading-relaxed max-w-[380px]"
            style={{ color: '#354b6b' }}
          >
            Set a goal, let the autonomous agent explore, and get a clear report.
          </p>
        </div>
      </div>

      {/* Right form panel (1fr) */}
      <div
        className="flex items-center justify-center p-6 sm:p-10"
        style={{ backgroundColor: '#f5f8ff' }}
      >
        <div className="animate-login-fade-up w-full max-w-[400px]">
          <div className="mb-7">
            <h1
              className="text-[28px] font-bold tracking-tight leading-tight mb-1.5"
              style={{ color: '#14213d' }}
            >
              Welcome back
            </h1>
            <p className="text-[14px]" style={{ color: '#354b6b' }}>
              Sign in to Testing Agent
            </p>
          </div>

          <form onSubmit={handleSubmit} noValidate>
            <div className="flex flex-col gap-[18px]">
              {/* Email */}
              <div>
                <label
                  htmlFor="login-email"
                  className="block text-[14px] font-bold mb-2"
                  style={{ color: '#14213d' }}
                >
                  Email
                </label>
                <input
                  id="login-email"
                  type="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value.replace(/\s+/g, ''))
                    if (error) setError('')
                  }}
                  placeholder="name@company.com"
                  required
                  autoComplete="email"
                  autoFocus
                  className="h-[48px] w-full rounded-xl px-4 text-[14px] bg-white outline-none transition-all border border-[#c5d6f0] text-[#14213d] placeholder:text-[#354b6b]/70 focus:border-[#415a77] focus:shadow-[0_0_0_4px_rgba(65,90,119,0.16)]"
                />
              </div>

              {/* Password */}
              <div>
                <label
                  htmlFor="login-password"
                  className="block text-[14px] font-bold mb-2"
                  style={{ color: '#14213d' }}
                >
                  Password
                </label>
                <div className="relative">
                  <input
                    id="login-password"
                    type={showPass ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value)
                      if (error) setError('')
                    }}
                    placeholder="Enter your password"
                    required
                    autoComplete="current-password"
                    className="h-[48px] w-full rounded-xl pl-4 pr-11 text-[14px] bg-white outline-none transition-all border border-[#c5d6f0] text-[#14213d] placeholder:text-[#354b6b]/70 focus:border-[#415a77] focus:shadow-[0_0_0_4px_rgba(65,90,119,0.16)]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPass((v) => !v)}
                    className="absolute right-3.5 top-1/2 -translate-y-1/2 text-[#354b6b] hover:text-[#14213d] transition-colors cursor-pointer"
                    aria-label={showPass ? 'Hide password' : 'Show password'}
                  >
                    {showPass ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}
                  </button>
                </div>

                {error && (
                  <p role="alert" className="mt-2 text-[13px] font-medium text-[#DC2626]">
                    {error}
                  </p>
                )}
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              className="mt-[24px] h-[48px] w-full rounded-xl bg-[#415a77] hover:bg-[#334861] text-white text-[15px] font-semibold transition-all duration-200 hover:-translate-y-[2px] disabled:opacity-70 disabled:hover:translate-y-0 cursor-pointer"
            >
              {loading ? 'Signing in...' : 'Sign in'}
            </button>
          </form>
        </div>
      </div>
    </div>
  )
}

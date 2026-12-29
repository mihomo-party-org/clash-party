import React, { useEffect, useRef, useState } from 'react'
import { Button, Input, Switch, Tooltip } from '@heroui/react'
import { BiCopy, BiImport, BiLinkExternal } from 'react-icons/bi'
import { IoIosHelpCircle, IoMdEye, IoMdEyeOff } from 'react-icons/io'
import { toast } from '@renderer/components/base/toast'
import SettingItem from '@renderer/components/base/base-setting-item'
import SettingCard from '@renderer/components/base/base-setting-card'
import BaseConfirmModal from '@renderer/components/base/base-confirm-modal'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { useTranslation } from 'react-i18next'
import { importMcpAgent, patchAppConfig as saveAppConfig } from '@renderer/utils/ipc'
import { mcpAgents, type McpAgent } from '../../../../shared/mcp-agents'

const agentNames: Record<McpAgent, string> = {
  cursor: 'Cursor',
  vscode: 'VS Code',
  'claude-code': 'Claude Code',
  codex: 'Codex'
}

const McpConfig: React.FC = () => {
  const { t } = useTranslation()
  const { appConfig, patchAppConfig, mutateAppConfig } = useAppConfig()
  const {
    mcpEnabled = false,
    mcpAllowWrites = false,
    mcpAutoApprove = false,
    mcpPort = 28765,
    mcpToken = ''
  } = appConfig || {}
  const [port, setPort] = useState(String(mcpPort))
  const [token, setToken] = useState(mcpToken)
  const [showToken, setShowToken] = useState(false)
  const [importing, setImporting] = useState<McpAgent>()
  const [confirmAgent, setConfirmAgent] = useState<'codex' | 'claude-code' | null>(null)
  const pendingSave = useRef<Promise<void>>(Promise.resolve())

  useEffect(() => {
    setPort(String(mcpPort))
  }, [mcpPort])
  useEffect(() => setToken(mcpToken), [mcpToken])

  const normalizedPort = (): number => {
    const value = Number(port)
    return Number.isInteger(value) && value >= 1024 && value <= 65535 ? value : 28765
  }

  const endpoint = `http://127.0.0.1:${normalizedPort()}/mcp`

  const copyText = async (value: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value)
      toast.success(t('common.copied'))
    } catch (error) {
      toast.error(String(error))
    }
  }

  const saveConnection = (patch: Partial<IAppConfig>): Promise<void> => {
    const task = pendingSave.current.catch(() => {}).then(() => saveAppConfig(patch))
    pendingSave.current = task
    return task.finally(() => mutateAppConfig())
  }

  const importAgent = async (agent: McpAgent): Promise<void> => {
    if (importing) return
    setImporting(agent)
    try {
      // Save edits even if the button was pressed immediately after editing a field.
      await saveConnection({ mcpPort: normalizedPort(), mcpToken: token.trim() })
      const result = await importMcpAgent(agent)
      if (result.status === 'error') {
        toast.error(t(`settings.mcp.importError.${result.code}`))
      } else if (result.status !== 'cancelled') {
        toast.success(t(`settings.mcp.importResult.${result.status}`, { agent: agentNames[agent] }))
      }
    } catch {
      toast.error(t('settings.mcp.importError.saveFailed'))
    } finally {
      setImporting(undefined)
    }
  }

  return (
    <SettingCard title={t('settings.mcp.title')}>
      <SettingItem title={t('settings.mcp.enabled')} divider={mcpEnabled}>
        <Switch
          size="sm"
          isDisabled={!!importing}
          isSelected={mcpEnabled}
          onValueChange={async (value) => {
            try {
              await patchAppConfig({ mcpEnabled: value })
            } catch (error) {
              toast.error(String(error))
            }
          }}
        />
      </SettingItem>
      {mcpEnabled && (
        <>
          <SettingItem title={t('settings.mcp.allowWrites')} divider>
            <Switch
              size="sm"
              isDisabled={!!importing}
              isSelected={mcpAllowWrites}
              onValueChange={async (value) => {
                try {
                  await patchAppConfig({ mcpAllowWrites: value })
                } catch (error) {
                  toast.error(String(error))
                }
              }}
            />
          </SettingItem>
          {mcpAllowWrites && (
            <SettingItem
              title={t('settings.mcp.autoApprove')}
              actions={
                <Tooltip content={t('settings.mcp.autoApproveHint')}>
                  <button
                    type="button"
                    aria-label={t('settings.mcp.autoApproveHint')}
                    className="ml-1.5 flex h-8 items-center text-default-400 hover:text-default-600 transition-colors cursor-help"
                  >
                    <IoIosHelpCircle className="text-base" />
                  </button>
                </Tooltip>
              }
              divider
            >
              <Switch
                size="sm"
                aria-label={t('settings.mcp.autoApprove')}
                isDisabled={!!importing}
                isSelected={mcpAutoApprove}
                onValueChange={async (value) => {
                  try {
                    await patchAppConfig({ mcpAutoApprove: value })
                  } catch (error) {
                    toast.error(String(error))
                  }
                }}
              />
            </SettingItem>
          )}
          <SettingItem title={t('settings.mcp.port')} divider>
            <Input
              size="sm"
              isDisabled={!!importing}
              className="w-28"
              classNames={{ input: 'text-right tabular-nums' }}
              type="number"
              min={1024}
              max={65535}
              value={port}
              onValueChange={setPort}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur()
              }}
              onBlur={async () => {
                const value = normalizedPort()
                setPort(String(value))
                try {
                  await saveConnection({ mcpPort: value })
                } catch {
                  toast.error(t('settings.mcp.importError.saveFailed'))
                }
              }}
            />
          </SettingItem>
          <SettingItem title={t('settings.mcp.token')} divider>
            <Input
              size="sm"
              isDisabled={!!importing}
              className="w-72"
              classNames={{ input: 'font-mono text-xs' }}
              type={showToken ? 'text' : 'password'}
              value={token}
              placeholder={t('settings.mcp.tokenPlaceholder')}
              onValueChange={setToken}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur()
              }}
              onBlur={async () => {
                try {
                  await saveConnection({ mcpToken: token.trim() })
                } catch {
                  toast.error(t('settings.mcp.importError.saveFailed'))
                }
              }}
              endContent={
                <div className="flex items-center gap-0.5 shrink-0">
                  <Button
                    isIconOnly
                    size="sm"
                    variant="light"
                    className="min-w-6 w-6 h-6 text-default-500 hover:text-foreground"
                    aria-label={showToken ? 'Hide token' : 'Show token'}
                    onPress={() => setShowToken((prev) => !prev)}
                  >
                    {showToken ? (
                      <IoMdEyeOff className="text-sm" />
                    ) : (
                      <IoMdEye className="text-sm" />
                    )}
                  </Button>
                  <Button
                    isIconOnly
                    size="sm"
                    variant="light"
                    className="min-w-6 w-6 h-6 text-default-500 hover:text-foreground"
                    isDisabled={!token.trim()}
                    aria-label="Copy token"
                    onPress={() => void copyText(token.trim())}
                  >
                    <BiCopy className="text-sm" />
                  </Button>
                </div>
              }
            />
          </SettingItem>
          <SettingItem title="MCP URL" divider>
            <div className="flex self-center min-w-0 items-center gap-1 rounded-md bg-default-100 pl-2.5 pr-1 h-7 max-w-full">
              <code className="font-mono text-xs text-default-700 select-all truncate">
                {endpoint}
              </code>
              <Button
                isIconOnly
                size="sm"
                variant="light"
                className="min-w-6 w-6 h-6 text-default-500 hover:text-foreground shrink-0"
                aria-label="Copy MCP URL"
                onPress={() => void copyText(endpoint)}
              >
                <BiCopy className="text-sm" />
              </Button>
            </div>
          </SettingItem>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pt-0.5">
            <div className="flex items-center">
              <h4 className="text-md leading-8 whitespace-nowrap">
                {t('settings.mcp.importTitle')}
              </h4>
              <Tooltip content={t('settings.mcp.importHint')} classNames={{ content: 'max-w-xs' }}>
                <button
                  type="button"
                  aria-label={t('settings.mcp.importHint')}
                  className="ml-1.5 flex h-8 items-center text-default-400 hover:text-default-600 transition-colors cursor-help"
                >
                  <IoIosHelpCircle className="text-base" />
                </button>
              </Tooltip>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {mcpAgents.map((agent, index) => (
                <React.Fragment key={agent}>
                  {index === 2 && (
                    <span className="mx-0.5 h-4 w-px bg-divider" aria-hidden="true" />
                  )}
                  <Button
                    size="sm"
                    variant="flat"
                    radius="md"
                    isDisabled={!!importing}
                    isLoading={importing === agent}
                    className="h-8 px-3 font-medium text-foreground-700 bg-default-100/80 border border-default-200/80 hover:bg-primary/10 hover:border-primary/40 hover:text-primary transition-colors"
                    startContent={
                      importing === agent ? undefined : agent === 'cursor' || agent === 'vscode' ? (
                        <BiLinkExternal className="text-sm opacity-70" />
                      ) : (
                        <BiImport className="text-sm opacity-70" />
                      )
                    }
                    onPress={() => {
                      if (agent === 'cursor' || agent === 'vscode') {
                        void importAgent(agent)
                      } else {
                        setConfirmAgent(agent)
                      }
                    }}
                  >
                    {agentNames[agent]}
                  </Button>
                </React.Fragment>
              ))}
            </div>
          </div>
        </>
      )}
      <BaseConfirmModal
        isOpen={confirmAgent !== null}
        title={t('settings.mcp.importTitle')}
        content={
          confirmAgent ? t('settings.mcp.importConfirm', { agent: agentNames[confirmAgent] }) : ''
        }
        detail={
          confirmAgent === 'codex'
            ? '~/.codex/config.toml'
            : confirmAgent === 'claude-code'
              ? '~/.claude.json'
              : undefined
        }
        confirmColor="primary"
        autoFocusCancel
        onCancel={() => setConfirmAgent(null)}
        onConfirm={() => {
          if (!confirmAgent) return
          const target = confirmAgent
          setConfirmAgent(null)
          void importAgent(target)
        }}
      />
    </SettingCard>
  )
}

export default McpConfig

import { Navigate } from 'react-router-dom'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { getSiderCardRoute, localOnlyCards, SIDER_CARD_ROUTES } from '@renderer/utils/sider'
import { lazy } from 'react'
import {
  Connections,
  DNS,
  Logs,
  Mihomo,
  NetworkPageComponent,
  Override,
  Profiles,
  Proxies,
  Resources,
  Rules,
  Settings,
  Sniffer,
  SubStore,
  Sysproxy,
  Traffic,
  Tun
} from './route-pages'

export { useDeferredRoutePreload } from './route-pages'

const RemoteProviders = lazy(() => import('@renderer/pages/remote-providers'))

export function useTargetRoutes(): typeof routes {
  const { appConfig } = useAppConfig()
  if (!appConfig?.remoteCore?.enabled) return routes
  return routes.map((route) => {
    if (route.path === '/profiles' || route.path === '/resources') {
      return { ...route, element: <RemoteProviders rules={route.path === '/resources'} /> }
    }
    if (route.path === '/mihomo') return { ...route, element: <Navigate to="/settings" replace /> }
    if ([...localOnlyCards].some((key) => route.path === SIDER_CARD_ROUTES[key])) {
      return { ...route, element: <Navigate to="/proxies" replace /> }
    }
    return route
  })
}

const HomeRedirect: React.FC = () => {
  const { appConfig } = useAppConfig()

  if (!appConfig) return null
  const dest = appConfig.rememberSelectedSiderCard ? appConfig.lastSelectedSiderCard : 'proxy'
  return <Navigate to={getSiderCardRoute(dest)} replace />
}

const routes = [
  {
    path: '/network',
    element: <NetworkPageComponent />
  },
  {
    path: '/mihomo',
    element: <Mihomo />
  },
  {
    path: '/sysproxy',
    element: <Sysproxy />
  },
  {
    path: '/tun',
    element: <Tun />
  },
  {
    path: '/proxies',
    element: <Proxies />
  },
  {
    path: '/rules',
    element: <Rules />
  },
  {
    path: '/resources',
    element: <Resources />
  },
  {
    path: '/dns',
    element: <DNS />
  },
  {
    path: '/sniffer',
    element: <Sniffer />
  },
  {
    path: '/logs',
    element: <Logs />
  },
  {
    path: '/connections',
    element: <Connections />
  },
  {
    path: '/override',
    element: <Override />
  },
  {
    path: '/profiles',
    element: <Profiles />
  },
  {
    path: '/settings',
    element: <Settings />
  },
  {
    path: '/substore',
    element: <SubStore />
  },
  {
    path: '/traffic',
    element: <Traffic />
  },
  {
    path: '/',
    element: <HomeRedirect />
  }
]

export default routes

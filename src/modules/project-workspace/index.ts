export { default as ProjectWorkspaceRoute } from '@/modules/project-workspace/ProjectWorkspaceRoute';
// useOptionalProjectActions: used by the plugins module so plugin UIs can archive/delete projects through the host.
export { useOptionalProjectActions } from '@/modules/project-workspace/context/ProjectsStateContext';
// useOptionalWorkspaceView: used by the sidebar's session ⋯ menu (PekChat) to open a session in chat/files/shell/git.
export { useOptionalWorkspaceView } from '@/modules/project-workspace/context/ProjectsStateContext';

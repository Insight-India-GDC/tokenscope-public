export interface RepoBinding {
  id: string
  // why(invariant): null for a binding made from Home, which knows the repository only by fingerprint until someone binds it by name.
  repository: string | null
  host: string
  bound_at: string
  bound_by_name: string | null
}

export interface RepoBindingList {
  repositories: RepoBinding[]
}

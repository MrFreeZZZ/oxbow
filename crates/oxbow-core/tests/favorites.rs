mod support;

use oxbow_core::Repo;
use support::Fixture;

#[test]
fn favorite_targets_follow_the_repository_format_and_only_public_history_roots() {
    if !support::git_at_least(2, 45) {
        return;
    }
    for hash in ["sha1", "sha256"] {
        for refs in ["files", "reftable"] {
            let mut fx = Fixture::with_formats(hash, refs);
            let repo = Repo::open(fx.path()).unwrap();
            assert!(!repo.favorite_path("file", None).unwrap());
            let first = fx.commit("file", "one", "first");
            fx.git(&["rm", "file"]);
            fx.git(&["commit", "-qm", "removed"]);
            let deleted = fx.git(&["rev-parse", "HEAD"]);
            let other = fx.commit("other", "two", "other");
            fx.git(&["reset", "--hard", &deleted]);
            fx.git(&["update-ref", "refs/private/test", &other]);
            let repo = repo.reopen().unwrap();
            assert!(repo.is_full_oid(&other));
            assert!(!repo.is_full_oid(&"0".repeat(other.len())));
            assert_eq!(repo.is_full_oid(&other[..40]), hash == "sha1");
            assert!(repo.favorite_commit(&first).unwrap());
            assert!(!repo.favorite_commit(&other).unwrap());
            // Source authorization belongs to the caller, which knows saved entries.
            assert!(repo.favorite_path("other", Some(&other)).unwrap());
            assert!(!repo.favorite_path("file", None).unwrap());
            assert!(repo.favorite_path("file", Some(&first)).unwrap());
            assert!(repo.favorite_path("file", Some(&deleted)).unwrap());
            fx.git(&["tag", "-a", "main", "-m", "only tag", &other]);
            assert!(repo.reopen().unwrap().favorite_commit(&other).unwrap());
            fx.git(&["tag", "-d", "main"]);
            fx.git(&["update-ref", "refs/remotes/origin/other", &other]);
            assert!(repo.reopen().unwrap().favorite_commit(&other).unwrap());
            fx.git(&["update-ref", "-d", "refs/remotes/origin/other"]);
            fx.git(&["switch", "--detach", &other]);
            assert!(repo.reopen().unwrap().favorite_commit(&other).unwrap());
            fx.git(&["switch", "main"]);
            fx.git(&["branch", "side", &other]);
            assert!(repo.reopen().unwrap().favorite_commit(&other).unwrap());
            fx.git(&["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/absent"]);
            let repo = repo.reopen().unwrap();
            assert!(repo.favorite_branches(&["refs/heads/gone"]).is_ok());
            assert!(repo.favorite_branches(&["refs/remotes/origin/HEAD"]).is_err());
        }
    }
}

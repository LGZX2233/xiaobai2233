"""Ship the contract and framework libraries from their authoritative sources."""
from pathlib import Path
from shutil import copy2, copytree, ignore_patterns

from setuptools import setup
from setuptools.command.build_py import build_py
from setuptools.command.sdist import sdist

KERNEL = Path(__file__).resolve().parent
SKILL_RESOURCES = Path("project_kernel", "_resources", "skills")


def copy_skills(source, destination):
    if source.is_dir():
        copytree(source, destination, dirs_exist_ok=True,
                 ignore=ignore_patterns(".skill-growth*", ".registry-*.tmp", ".skill-write-*.tmp"))


class BuildWithContracts(build_py):
    def run(self):
        super().run()
        source = KERNEL / "contracts"
        destination = Path(self.build_lib) / "project_kernel" / "_resources" / "contracts"
        for path in sorted(source.rglob("*.json")):
            target = destination / path.relative_to(source)
            target.parent.mkdir(parents=True, exist_ok=True)
            copy2(path, target)
        skills = KERNEL.parent / "skills"
        if not skills.is_dir():
            skills = KERNEL / "src" / SKILL_RESOURCES
        copy_skills(skills, Path(self.build_lib) / SKILL_RESOURCES)


class SourceWithSkills(sdist):
    def make_release_tree(self, base_dir, files):
        super().make_release_tree(base_dir, files)
        # A normal PEP 517 build creates the wheel from the unpacked sdist.
        copy_skills(KERNEL.parent / "skills", Path(base_dir) / "src" / SKILL_RESOURCES)


setup(cmdclass={"build_py": BuildWithContracts, "sdist": SourceWithSkills})

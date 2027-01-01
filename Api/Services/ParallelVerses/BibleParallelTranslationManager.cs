using System.Collections.Generic;
using System.Linq;
using BibleNote.Services.ModulesManager.Models.Exceptions;
using BibleNote.Services.ModulesManager.Scheme.Module;
using BibleNote.Services.ParallelVerses.Contracts;
using Microsoft.Extensions.Logging;

namespace BibleNote.Services.ParallelVerses
{
    class BibleParallelTranslationManager : IBibleParallelTranslationManager
    {
        private ILogger<BibleParallelTranslationManager> _log;

        public BibleParallelTranslationManager(ILogger<BibleParallelTranslationManager> log)
        {
            _log = log;
        }

        public bool MergeModuleWithMainBible(ModuleInfo baseModuleInfo, ModuleInfo parallelModuleInfo)
        {
            if (baseModuleInfo != null && baseModuleInfo.ShortName != parallelModuleInfo.ShortName)
            {
                try
                {
                    // Reimport replaces the previous module's aliases, including
                    // stale entries copied into the main Bible by older versions.
                    RemoveBookAbbreviationsFromMainBible(baseModuleInfo, parallelModuleInfo.ShortName, false);
                    var used = new HashSet<string>(baseModuleInfo.BibleStructure.BibleBooks
                        .SelectMany(book => book.AllAbbreviations.Keys), System.StringComparer.OrdinalIgnoreCase);
                    var aliases = parallelModuleInfo.BibleStructure.AllAbbreviations.Values
                        .Where(a => string.IsNullOrEmpty(a.ModuleName)).ToLookup(a => a.BibleBook.Index);
                    foreach (var baseBook in baseModuleInfo.BibleStructure.BibleBooks)
                    {
                        foreach (var alias in aliases[baseBook.Index])
                        {
                            if (used.Add(alias.Value))
                            {
                                baseBook.Abbreviations.Add(new Abbreviation(alias.Value)
                                {
                                    ModuleName = parallelModuleInfo.ShortName,
                                    IsFullBookName = alias.IsFullBookName
                                });
                            }
                        }
                    }
                    baseModuleInfo.BibleStructure.InvalidateAbbreviations();

                    //merge alphabets
                    if (!string.IsNullOrEmpty(parallelModuleInfo.BibleStructure.Alphabet))
                    {
                        foreach (var c in parallelModuleInfo.BibleStructure.Alphabet)
                        {
                            if (!baseModuleInfo.BibleStructure.Alphabet.Contains(c))
                                baseModuleInfo.BibleStructure.Alphabet += c;
                        }
                    }

                    return true;
                }
                catch (ModuleNotFoundException e) 
                {
                    _log.LogWarning(e.ToString());
                }
            }

            return false;
        }


        public void RemoveBookAbbreviationsFromMainBible(
            ModuleInfo baseModuleInfo, 
            string parallelModuleName, 
            bool removeAllParallelModulesAbbriviations)
        {
            if (baseModuleInfo != null && baseModuleInfo.ShortName != parallelModuleName)
            {
                try
                {
                    foreach (var baseBook in baseModuleInfo.BibleStructure.BibleBooks)
                    {
                        baseBook.Abbreviations.RemoveAll(abbr =>
                            (removeAllParallelModulesAbbriviations && !string.IsNullOrEmpty(abbr.ModuleName))
                            || (!removeAllParallelModulesAbbriviations && string.Equals(abbr.ModuleName, parallelModuleName, System.StringComparison.OrdinalIgnoreCase)));
                    }
                    baseModuleInfo.BibleStructure.InvalidateAbbreviations();
                }
                catch (ModuleNotFoundException e) 
                {
                    _log.LogWarning(e.ToString());
                }
            }
        }

        public void MergeAllModulesWithMainBible(ModuleInfo baseModule, IEnumerable<ModuleInfo> otherModules)
        {
            foreach (var module in otherModules
                .Where(m => m.Type == ModuleType.Bible || m.Type == ModuleType.Strong))
            {
                MergeModuleWithMainBible(baseModule, module);
            }
        }
    }
}
